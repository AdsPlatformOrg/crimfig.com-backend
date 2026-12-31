import { randomUUID } from 'crypto';
import { WITHDRAWAL_FEE_POLICY, WITHDRAWAL_REFUND_POLICY } from './withdrawal-fees';
import { priceWithdrawal, PRICING_RULES, samePrice, WalletSources } from './wallet-sources';
import { billingReader } from './billing-reader';
import { ownerMoney, pricedAt } from '../../financial-security/money-facts';
import { createHash } from 'crypto';
import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '@crimfig/database/schema';
import { billingBankAccounts, billingTransactions, billingWallets, billingWithdrawalRequests, queueSecurityEmail, withdrawalApproverIds } from '@crimfig/database/schema';
import { payoutRange } from '@crimfig/shared';
import { and, eq, lt, sql } from 'drizzle-orm';
import { DATABASE_TOKEN } from '../database/database.module';
import { CrimfigRateService } from '../exchange-rate/crimfig-rate.service';
import { CrimfigRate, crimfigRate, rateText } from '../exchange-rate/crimfig-rate';
import { PaystackService } from '../providers/paystack.service';
import { verifiedTransferOutcome, withdrawalBalances, withdrawalTransition } from './withdrawal-state';

/** Long enough to receive an emailed code. The naira amount is worked out again when an approved request is sent. */
const QUOTE_LIFETIME_MS = 20 * 60 * 1000;

/** Atomic completion authority for version-2 reserved withdrawals. Not a public/provider entry point.
 * Caller must authenticate provider evidence before calling. Never adopt historical unreceipted rows.
 * Reservation/dispatch/reconciliation and webhook integration must be verified before activation.
 */
@Injectable()
export class WithdrawalLedgerService {
  constructor(@Inject(DATABASE_TOKEN) private readonly db: NodePgDatabase<typeof schema>,
    private readonly paystack: PaystackService, private readonly rates: CrimfigRateService) {}

  referenceForRequest(userId: string, requestId: string) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId) ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) {
      throw new ConflictException('Invalid withdrawal request identity');
    }
    return 'wd_' + createHash('sha256').update(userId + ':' + requestId.toLowerCase()).digest('hex').slice(0, 40);
  }

  /** Durable server quote in a reserved internal event/reference namespace.
   * The webhook dispatcher only accepts charge.success and transfer.*; it cannot write this namespace. */
  async quote(userId: string, requestId: string, bankAccountId: string, cents: number) {
    const reference = this.referenceForRequest(userId, requestId);
    if (!Number.isSafeInteger(cents) || cents < 500 || cents > 2147483647) throw new ConflictException('Invalid withdrawal amount');
    return this.db.transaction(async tx => {
      await tx.execute(sql`set local lock_timeout = '5s'`);
      await tx.execute(sql`set local statement_timeout = '8s'`);
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`withdrawal:${reference}`}, 0))`);
      const [existing] = await tx.select().from(schema.billingProviderEvents).where(and(
        eq(schema.billingProviderEvents.provider, 'paystack'), eq(schema.billingProviderEvents.reference, `internal.withdrawal.quote:${reference}`), eq(schema.billingProviderEvents.eventType, 'internal.withdrawal.quote')));
      if (existing) {
        const prior = existing.rawPayload as any;
        if (prior?.userId !== userId || prior.bankAccountId !== bankAccountId || prior.amountUsdCents !== cents ||
            prior.domain !== this.paystack.paymentDomain() || prior.policy !== WITHDRAWAL_FEE_POLICY || !Number.isFinite(Date.parse(prior.expiresAt)) || Date.parse(prior.expiresAt) <= Date.now()) {
          throw new ConflictException('Quote expired or details changed; request a new quote with a new requestId');
        }
        return prior;
      }
      const [owner] = await tx.select({ status: schema.users.status }).from(schema.users).where(eq(schema.users.id, userId));
      const [bank] = await tx.select().from(billingBankAccounts).where(and(eq(billingBankAccounts.id, bankAccountId), eq(billingBankAccounts.userId, userId)));
      if (owner?.status !== 'ACTIVE' || !bank?.isVerified || !bank.recipientCode) throw new ConflictException('A verified owned recipient and active account are required');
      const fx = await this.rates.current(tx), money = await ownerMoney(billingReader(tx), userId, this.paystack.paymentDomain());
      if (!money || money.held || money.balanceUsdCents < cents) throw new ConflictException('This amount cannot be withdrawn now');
      const now = Date.now(), priced = this.price(money.sources, cents, now, fx);
      if (!priced) throw new ConflictException('This amount cannot be withdrawn now');
      const quote = { ...priced, pricing: PRICING_RULES, pricedAt: new Date(now).toISOString(), refundPolicy: WITHDRAWAL_REFUND_POLICY, quoteId: randomUUID(), reference, requestId: requestId.toLowerCase(),
        userId, bankAccountId, recipientCode: bank.recipientCode, amountUsdCents: cents, rateId: fx.rateId, rate: fx.sell,
        domain: this.paystack.paymentDomain(), expiresAt: new Date(Date.now() + QUOTE_LIFETIME_MS).toISOString() };
      await tx.insert(schema.billingProviderEvents).values({ provider: 'paystack', reference: `internal.withdrawal.quote:${reference}`,
        eventType: 'internal.withdrawal.quote', rawPayload: quote, processed: true, processedAt: new Date() });
      return quote;
    });
  }

  async reserve(userId: string, requestId: string, bankAccountId: string, cents: number, confirmedQuoteId: string, authorityDigest?: string) {
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    const identity = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!identity.test(userId) || !uuid.test(requestId) || !identity.test(bankAccountId) ||
        !Number.isSafeInteger(cents) || cents < 500 || cents > 2147483647) throw new ConflictException('Invalid withdrawal request');
    const reference = this.referenceForRequest(userId, requestId);
    return this.db.transaction(async tx => {
      await tx.execute(sql`set local lock_timeout = '5s'`);
      await tx.execute(sql`set local statement_timeout = '8s'`);
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`withdrawal:${reference}`}, 0))`);
      const [existing] = await tx.select().from(billingTransactions).where(eq(billingTransactions.reference, reference)).for('update');
      if (existing) {
        let metadata: any; try { metadata = JSON.parse(existing.metadata || '{}'); } catch { metadata = {}; }
        if (existing.userId !== userId || existing.type !== 'wallet_withdraw' || existing.provider !== 'paystack' ||
            existing.amountUsdCents !== cents || metadata.withdrawalVersion !== 2 ||
            metadata.bankAccountId !== bankAccountId || metadata.domain !== this.paystack.paymentDomain() ||
            metadata.payoutQuote?.quoteId !== confirmedQuoteId ||
            (authorityDigest && metadata.authorityDigest !== authorityDigest)) {
          throw new ConflictException('Withdrawal request is already bound to different details');
        }
        const [prior] = await tx.select().from(billingWithdrawalRequests).where(eq(billingWithdrawalRequests.transactionId, existing.id));
        if (!prior) throw new ConflictException('Withdrawal reservation requires reconciliation');
        return { withdrawalId: prior.id, reference, status: prior.status, alreadyReserved: true };
      }
      const [record] = await tx.select().from(schema.billingProviderEvents).where(and(
        eq(schema.billingProviderEvents.provider, 'paystack'), eq(schema.billingProviderEvents.reference, `internal.withdrawal.quote:${reference}`), eq(schema.billingProviderEvents.eventType, 'internal.withdrawal.quote')));
      const confirmedQuote = record?.rawPayload as any;
      if (!confirmedQuote || confirmedQuote.quoteId !== confirmedQuoteId || confirmedQuote.userId !== userId ||
          confirmedQuote.bankAccountId !== bankAccountId || confirmedQuote.amountUsdCents !== cents || confirmedQuote.pricing !== PRICING_RULES ||
          confirmedQuote.domain !== this.paystack.paymentDomain() || confirmedQuote.policy !== WITHDRAWAL_FEE_POLICY ||
          !Number.isFinite(Date.parse(confirmedQuote.expiresAt)) || Date.parse(confirmedQuote.expiresAt) <= Date.now()) {
        throw new ConflictException('A current matching payout quote must be confirmed');
      }
      const [owner] = await tx.select({ id: schema.users.id, status: schema.users.status }).from(schema.users).where(eq(schema.users.id, userId)).for('update');
      if (owner?.status !== 'ACTIVE') throw new ConflictException('Account unavailable for withdrawal');
      const [bank] = await tx.select().from(billingBankAccounts).where(and(eq(billingBankAccounts.id, bankAccountId),
        eq(billingBankAccounts.userId, userId))).for('update');
      if (!bank?.isVerified || !/^RCP_[A-Za-z0-9]+$/.test(bank.recipientCode || '')) throw new ConflictException('A verified owned recipient is required');
      if (confirmedQuote.recipientCode !== bank.recipientCode) throw new ConflictException('Recipient changed; review a new payout quote');
      // Only saved rates are read; nothing calls a provider inside this transaction. A pause stops new requests.
      await this.rates.current(tx);
      const [row] = await tx.select().from(schema.billingExchangeRates).where(eq(schema.billingExchangeRates.id, confirmedQuote.rateId)).limit(1);
      // The quote was made from a current rate minutes ago. Sending always uses a current rate.
      const rate = crimfigRate(row, null);
      if (!rate) throw new ConflictException('Payout quote requires reconciliation');
      const [wallet] = await tx.select().from(billingWallets).where(eq(billingWallets.userId, userId)).for('update');
      if (!wallet || wallet.balanceUsdCents < cents) throw new ConflictException('Insufficient available balance');
      // The wallet is locked, so the money cannot change while its sources are checked again.
      const money = await ownerMoney(billingReader(tx), userId, this.paystack.paymentDomain()), at = pricedAt({ payoutQuote: confirmedQuote }, Date.now());
      if (!money || money.held) throw new ConflictException('This amount cannot be withdrawn now');
      const priced = at === null ? null : this.price(money.sources, cents, at, rate);
      if (!priced || !samePrice(priced, confirmedQuote)) throw new ConflictException('Your available money changed; request a new quote with a new requestId');
      const amountKobo = priced.netKobo;
      const balances = withdrawalBalances(wallet.balanceUsdCents, wallet.lockedUsdCents, { availableDelta: -cents, lockedDelta: cents });
      const [intent] = await tx.insert(billingTransactions).values({ userId, type: 'wallet_withdraw', status: 'pending',
        amountUsdCents: cents, amountNgnKobo: amountKobo, exchangeRateId: rate.rateId, provider: 'paystack', reference,
        exchangeRateNumeric: rateText(rate.sellMicros),
        balanceBeforeUsdCents: wallet.balanceUsdCents, balanceAfterUsdCents: balances.available,
        metadata: JSON.stringify({ withdrawalVersion: 2, requestId: requestId.toLowerCase(), bankAccountId, authorityDigest,
          recipientCode: bank.recipientCode, domain: this.paystack.paymentDomain(), dispatch: 'not_started',
          payoutQuote: confirmedQuote, agreedRange: payoutRange(confirmedQuote.netKobo) }) }).returning();
      const [withdrawal] = await tx.insert(billingWithdrawalRequests).values({ userId, bankAccountId,
        amountUsdCents: cents, amountNgnKobo: amountKobo, exchangeRateId: rate.rateId,
        transactionId: intent.id, paystackTransferReference: reference, status: 'pending' }).returning();
      await tx.update(billingWallets).set({ balanceUsdCents: balances.available, lockedUsdCents: balances.locked,
        version: wallet.version + 1, updatedAt: new Date() }).where(eq(billingWallets.id, wallet.id));
      if (authorityDigest) {
        await queueSecurityEmail(tx, { key: `withdrawal-received:${reference}`, kind: 'withdrawal_received', userId, detail: { amountUsdCents: cents, bankEnding: bank.accountNumber.slice(-4) } });
        for (const approver of await withdrawalApproverIds(tx, userId))
          await queueSecurityEmail(tx, { key: `approval-needed:${reference}:${approver}`, kind: 'approval_needed', userId: approver, detail: { amountUsdCents: cents } });
      }
      return { withdrawalId: withdrawal.id, reference, status: withdrawal.status, alreadyReserved: false };
    });
  }

  /** With `start`, commits ownership of one sending attempt and fixes the exact naira amount before any provider call.
   * A started request is never replayed. Only a closed attempt that never started at the gateway can be reopened. */
  async dispatchIntent(userId: string, reference: string, start: boolean) {
    if (!/^[a-z0-9_-]{16,50}$/.test(reference)) throw new NotFoundException('Withdrawal not found');
    return this.db.transaction(async tx => {
      await tx.execute(sql`set local lock_timeout = '5s'`);
      await tx.execute(sql`set local statement_timeout = '8s'`);
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`withdrawal:${reference}`}, 0))`);
      const [intent] = await tx.select().from(billingTransactions).where(and(eq(billingTransactions.reference, reference),
        eq(billingTransactions.userId, userId))).for('update');
      if (!intent) throw new NotFoundException('Withdrawal not found');
      let metadata: any; try { metadata = JSON.parse(intent.metadata || '{}'); } catch { metadata = {}; }
      if (intent.type !== 'wallet_withdraw' || intent.provider !== 'paystack' || metadata.withdrawalVersion !== 2 ||
          metadata.domain !== this.paystack.paymentDomain() || !/^RCP_[A-Za-z0-9]+$/.test(metadata.recipientCode || '') ||
          !Number.isSafeInteger(intent.amountNgnKobo) || intent.amountNgnKobo! <= 0 ||
          !['not_started', 'started'].includes(metadata.dispatch)) throw new ConflictException('Withdrawal requires reconciliation');
      const [withdrawal] = await tx.select().from(billingWithdrawalRequests).where(and(
        eq(billingWithdrawalRequests.transactionId, intent.id), eq(billingWithdrawalRequests.userId, userId),
        eq(billingWithdrawalRequests.paystackTransferReference, reference))).for('update');
      if (!withdrawal || withdrawal.amountUsdCents !== intent.amountUsdCents || withdrawal.amountNgnKobo !== intent.amountNgnKobo ||
          withdrawal.bankAccountId !== metadata.bankAccountId || withdrawal.exchangeRateId !== intent.exchangeRateId) {
        throw new ConflictException('Withdrawal reservation requires reconciliation');
      }
      let claimed = false, amountKobo = intent.amountNgnKobo!;
      if (start && !metadata.confirmAgain && metadata.dispatch === 'not_started' && intent.status === 'pending' && withdrawal.status === 'pending') {
        const [owner] = await tx.select({ status: schema.users.status }).from(schema.users).where(eq(schema.users.id, userId)).for('update');
        if (owner?.status !== 'ACTIVE') throw new ConflictException('Account unavailable for withdrawal');
        const [bank] = await tx.select().from(billingBankAccounts).where(and(eq(billingBankAccounts.id, withdrawal.bankAccountId),
          eq(billingBankAccounts.userId, userId))).for('update');
        if (!bank?.isVerified || bank.recipientCode !== metadata.recipientCode) throw new ConflictException('Reserved recipient requires reconciliation');
        const money = await ownerMoney(billingReader(tx), userId, metadata.domain, reference);
        // A dispute keeps the money set aside until staff decide. Nothing is sent and the owner need not confirm again.
        if (!money || money.held) throw new ConflictException('Withdrawals are paused for this account');
        const now = this.payoutNow(metadata, intent.amountUsdCents, money.sources, await this.rates.current(tx));
        if (!now) {
          metadata.confirmAgain = true;
          await tx.update(billingTransactions).set({ metadata: JSON.stringify(metadata), updatedAt: new Date() }).where(eq(billingTransactions.id, intent.id));
          await queueSecurityEmail(tx, { key: `withdrawal-confirm-again:${reference}`, kind: 'withdrawal_confirm_again', userId, detail: { amountUsdCents: intent.amountUsdCents } });
        } else {
          metadata.dispatch = 'started'; metadata.dispatchStartedAt = new Date().toISOString(); metadata.attempt = (metadata.attempt ?? 0) + 1;
          metadata.payoutQuote = now; amountKobo = now.netKobo;
          await tx.update(billingTransactions).set({ metadata: JSON.stringify(metadata), amountNgnKobo: amountKobo, exchangeRateId: now.rateId,
            exchangeRateNumeric: String(now.rate), updatedAt: new Date() }).where(eq(billingTransactions.id, intent.id));
          await tx.update(billingWithdrawalRequests).set({ status: 'processing', amountNgnKobo: amountKobo, exchangeRateId: now.rateId, updatedAt: new Date() }).where(eq(billingWithdrawalRequests.id, withdrawal.id));
          claimed = true;
        }
      }
      const reconciliation = metadata.refundReconciliation;
      let refund: { grossUsdCents: number; refundUsdCents: number; retainedUsdCents: number; retainedKobo: number } | undefined;
      if (reconciliation && ['failed', 'reversed'].includes(withdrawal.status)) {
        if (![reconciliation.refundUsdCents, reconciliation.retainedUsdCents, reconciliation.retainedKobo]
          .every(value => Number.isSafeInteger(value) && value >= 0 && value <= 2147483647) ||
          reconciliation.refundUsdCents + reconciliation.retainedUsdCents !== intent.amountUsdCents) throw new ConflictException('Refund receipt requires reconciliation');
        refund = { grossUsdCents: intent.amountUsdCents, refundUsdCents: reconciliation.refundUsdCents,
          retainedUsdCents: reconciliation.retainedUsdCents, retainedKobo: reconciliation.retainedKobo };
      }
      return { claimed, userId, reference, withdrawalId: withdrawal.id, status: claimed ? 'processing' : withdrawal.status,
        authorityDigest: typeof metadata.authorityDigest === 'string' ? metadata.authorityDigest : undefined,
        amountUsdCents: intent.amountUsdCents, amountKobo, attempt: (metadata.attempt ?? 0) as number, confirmAgain: metadata.confirmAgain === true, recipientCode: metadata.recipientCode as string,
        domain: metadata.domain as 'test' | 'live', transferCode: withdrawal.paystackTransferCode,
        dispatchStarted: metadata.dispatch === 'started', refund };
    });
  }

  private price(sources: WalletSources, cents: number, at: number, fx: CrimfigRate) {
    try { return priceWithdrawal(sources, cents, at, fx.sellMicros); }
    catch { throw new ConflictException('Choose another withdrawal amount; a positive exact net quote is unavailable at this fee boundary'); }
  }
  /** The final quote at today's rate, or null when it is outside what the owner accepted or was priced under older rules. */
  private payoutNow(metadata: any, cents: number, sources: WalletSources, fx: CrimfigRate) {
    const quote = metadata.payoutQuote;
    if (!quote || !metadata.agreedRange) throw new ConflictException('Withdrawal requires reconciliation');
    if (quote.pricing !== PRICING_RULES) return null;
    const at = pricedAt(metadata, Date.now()), priced = at === null ? null : this.price(sources, cents, at, fx);
    if (!priced) throw new ConflictException('Withdrawal requires reconciliation');
    if (priced.netKobo < metadata.agreedRange.minimumKobo || priced.netKobo > metadata.agreedRange.maximumKobo) return null;
    return { ...quote, ...priced, rateId: fx.rateId, rate: fx.sell };
  }
  /** Requests made before the CrimFig rate must be confirmed again, so nobody is paid at a rate they did not accept. */
  async askAgainForOldRequests() {
    const rows = await this.db.select({ id: billingTransactions.id, reference: billingTransactions.reference }).from(billingTransactions).where(and(
      eq(billingTransactions.type, 'wallet_withdraw'), eq(billingTransactions.status, 'pending'), sql`${billingTransactions.reference} like 'wd\\_%'`,
      sql`${billingTransactions.metadata} like '%"dispatch":"not_started"%' and ${billingTransactions.metadata} not like '%"confirmAgain":true%' and ${billingTransactions.metadata} not like ${`%"pricing":"${PRICING_RULES}"%`}`)).limit(100);
    for (const { id, reference } of rows) await this.db.transaction(async tx => {
      await tx.execute(sql`set local lock_timeout = '5s'`);
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`withdrawal:${reference}`}, 0))`);
      const [intent] = await tx.select().from(billingTransactions).where(eq(billingTransactions.id, id)).for('update');
      const metadata = JSON.parse(intent.metadata || '{}');
      if (intent.status !== 'pending' || metadata.dispatch !== 'not_started' || metadata.confirmAgain || metadata.payoutQuote?.pricing === PRICING_RULES) return;
      await tx.update(billingTransactions).set({ metadata: JSON.stringify({ ...metadata, confirmAgain: true }), updatedAt: new Date() }).where(eq(billingTransactions.id, id));
      await queueSecurityEmail(tx, { key: `withdrawal-confirm-again:${reference}`, kind: 'withdrawal_confirm_again', userId: intent.userId, detail: { amountUsdCents: intent.amountUsdCents } });
    });
  }

  /** Call only after the gateway has closed this attempt without starting it. The request waits for the next try. */
  async reopen(reference: string, attempt: number) {
    return this.db.transaction(async tx => {
      await tx.execute(sql`set local lock_timeout = '5s'`);
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`withdrawal:${reference}`}, 0))`);
      const [intent] = await tx.select().from(billingTransactions).where(and(eq(billingTransactions.reference, reference), eq(billingTransactions.type, 'wallet_withdraw'))).for('update');
      let metadata: any; try { metadata = JSON.parse(intent?.metadata || '{}'); } catch { metadata = {}; }
      if (intent?.status !== 'pending' || metadata.withdrawalVersion !== 2 || metadata.dispatch !== 'started' || metadata.attempt !== attempt || !Number.isSafeInteger(attempt)) return false;
      const reopened = await tx.update(billingWithdrawalRequests).set({ status: 'pending', updatedAt: new Date() }).where(and(
        eq(billingWithdrawalRequests.transactionId, intent.id), eq(billingWithdrawalRequests.status, 'processing'))).returning({ id: billingWithdrawalRequests.id });
      if (reopened.length !== 1) return false;
      await tx.update(billingTransactions).set({ metadata: JSON.stringify({ ...metadata, dispatch: 'not_started' }), updatedAt: new Date() }).where(eq(billingTransactions.id, intent.id));
      return true;
    });
  }
  /** Call only when the gateway confirms that Paystack refused this attempt and that no transfer exists. Returns the money once. */
  async returnNotSent(reference: string, attempt: number) {
    return this.db.transaction(async tx => {
      await tx.execute(sql`set local lock_timeout = '5s'`);
      await tx.execute(sql`set local statement_timeout = '8s'`);
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`withdrawal:${reference}`}, 0))`);
      const [intent] = await tx.select().from(billingTransactions).where(and(eq(billingTransactions.reference, reference), eq(billingTransactions.type, 'wallet_withdraw'))).for('update');
      let metadata: any; try { metadata = JSON.parse(intent?.metadata || '{}'); } catch { metadata = {}; }
      if (!intent || metadata.withdrawalVersion !== 2 || metadata.dispatch !== 'started' || metadata.attempt !== attempt || !Number.isSafeInteger(attempt)) throw new ConflictException('Withdrawal requires reconciliation');
      if (intent.status === 'failed' && metadata.notSent === true) return false;
      const [withdrawal] = await tx.select().from(billingWithdrawalRequests).where(and(eq(billingWithdrawalRequests.transactionId, intent.id),
        eq(billingWithdrawalRequests.userId, intent.userId), eq(billingWithdrawalRequests.paystackTransferReference, reference))).for('update');
      if (intent.status !== 'pending' || withdrawal?.status !== 'processing' || withdrawal.paystackTransferCode || withdrawal.amountUsdCents !== intent.amountUsdCents) throw new ConflictException('Withdrawal requires reconciliation');
      const [wallet] = await tx.select().from(billingWallets).where(eq(billingWallets.userId, intent.userId)).for('update');
      if (!wallet) throw new ConflictException('Withdrawal wallet unavailable');
      const balances = withdrawalBalances(wallet.balanceUsdCents, wallet.lockedUsdCents, withdrawalTransition('processing', 'failed', intent.amountUsdCents)), now = new Date();
      await tx.update(billingWallets).set({ balanceUsdCents: balances.available, lockedUsdCents: balances.locked, version: wallet.version + 1, updatedAt: now }).where(eq(billingWallets.id, wallet.id));
      await tx.update(billingWithdrawalRequests).set({ status: 'failed', processedAt: now, updatedAt: now }).where(eq(billingWithdrawalRequests.id, withdrawal.id));
      await tx.update(billingTransactions).set({ status: 'failed', failureReason: 'Not accepted by the payment provider', balanceAfterUsdCents: balances.available, updatedAt: now,
        metadata: JSON.stringify({ ...metadata, notSent: true, terminalStatus: 'failed', terminalAvailableDelta: intent.amountUsdCents, terminalLockedDelta: -intent.amountUsdCents }) }).where(eq(billingTransactions.id, intent.id));
      await queueSecurityEmail(tx, { key: `withdrawal-failed:${reference}`, kind: 'withdrawal_returned', userId: intent.userId, detail: { amountUsdCents: intent.amountUsdCents } });
      return true;
    });
  }
  /** Payouts whose sending began a while ago and has no final result yet. */
  async unfinishedPayouts(olderThanMs: number) {
    const rows = await this.db.select({ reference: billingTransactions.reference, userId: billingTransactions.userId }).from(billingWithdrawalRequests)
      .innerJoin(billingTransactions, eq(billingTransactions.id, billingWithdrawalRequests.transactionId))
      .where(and(eq(billingWithdrawalRequests.status, 'processing'), eq(billingTransactions.status, 'pending'), eq(billingTransactions.type, 'wallet_withdraw'),
        lt(billingWithdrawalRequests.updatedAt, new Date(Date.now() - olderThanMs)))).orderBy(billingWithdrawalRequests.updatedAt).limit(20);
    return rows.map(row => ({ userId: row.userId, reference: row.reference! }));
  }
  async sent(userId: string, reference: string, amountUsdCents: number) {
    await queueSecurityEmail(this.db, { key: `withdrawal-sent:${reference}`, kind: 'withdrawal_sent', userId, detail: { amountUsdCents } });
  }

  /** Staff decision. The money goes back once, and the reason stays with staff. */
  async refuse(actorId: string, reference: string, reason: string) {
    if (!/^wd_[a-f0-9]{40}$/.test(reference)) throw new NotFoundException('Withdrawal not found');
    const [owned] = await this.db.select({ userId: billingTransactions.userId }).from(billingTransactions).where(and(eq(billingTransactions.reference, reference), eq(billingTransactions.type, 'wallet_withdraw')));
    if (!owned) throw new NotFoundException('Withdrawal not found');
    if (owned.userId === actorId) throw new ConflictException('Another administrator must decide on your own withdrawal');
    return this.returnUnsent(owned.userId, reference, { actorId, reason });
  }
  /** Only a provably undispatched intent can be cancelled/refunded without provider evidence. */
  async cancel(userId: string, reference: string) { return this.returnUnsent(userId, reference); }
  private async returnUnsent(userId: string, reference: string, refusal?: { actorId: string; reason: string }) {
    if (!/^[a-z0-9_-]{16,50}$/.test(reference)) throw new NotFoundException('Withdrawal not found');
    return this.db.transaction(async tx => {
      await tx.execute(sql`set local lock_timeout = '5s'`);
      await tx.execute(sql`set local statement_timeout = '8s'`);
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`withdrawal:${reference}`}, 0))`);
      const [intent] = await tx.select().from(billingTransactions).where(and(eq(billingTransactions.reference, reference),
        eq(billingTransactions.userId, userId))).for('update');
      if (!intent) throw new NotFoundException('Withdrawal not found');
      let metadata: any; try { metadata = JSON.parse(intent.metadata || '{}'); } catch { metadata = {}; }
      if (intent.type !== 'wallet_withdraw' || intent.provider !== 'paystack' || metadata.withdrawalVersion !== 2 ||
          metadata.domain !== this.paystack.paymentDomain() || metadata.dispatch !== 'not_started') {
        throw new ConflictException('Dispatched or historical withdrawal requires provider reconciliation');
      }
      const [withdrawal] = await tx.select().from(billingWithdrawalRequests).where(and(
        eq(billingWithdrawalRequests.transactionId, intent.id), eq(billingWithdrawalRequests.userId, userId),
        eq(billingWithdrawalRequests.paystackTransferReference, reference))).for('update');
      if (!withdrawal || withdrawal.amountUsdCents !== intent.amountUsdCents || withdrawal.amountNgnKobo !== intent.amountNgnKobo ||
          withdrawal.bankAccountId !== metadata.bankAccountId || withdrawal.exchangeRateId !== intent.exchangeRateId) {
        throw new ConflictException('Withdrawal reservation requires reconciliation');
      }
      if (withdrawal.status === 'cancelled' && intent.status === 'failed' && metadata.cancelled === true) {
        if (refusal && !metadata.refused) throw new ConflictException('The owner already cancelled this withdrawal');
        return { withdrawalId: withdrawal.id, reference, status: 'cancelled', alreadyCancelled: true };
      }
      if (withdrawal.status !== 'pending' || intent.status !== 'pending') throw new ConflictException('Withdrawal cannot be cancelled');
      const [wallet] = await tx.select().from(billingWallets).where(eq(billingWallets.userId, userId)).for('update');
      if (!wallet) throw new ConflictException('Withdrawal wallet unavailable');
      const balances = withdrawalBalances(wallet.balanceUsdCents, wallet.lockedUsdCents,
        withdrawalTransition('pending', 'failed', intent.amountUsdCents));
      await tx.update(billingWallets).set({ balanceUsdCents: balances.available, lockedUsdCents: balances.locked,
        version: wallet.version + 1, updatedAt: new Date() }).where(eq(billingWallets.id, wallet.id));
      await tx.update(billingWithdrawalRequests).set({ status: 'cancelled', updatedAt: new Date(), processedAt: new Date() })
        .where(eq(billingWithdrawalRequests.id, withdrawal.id));
      await tx.update(billingTransactions).set({ status: 'failed', failureReason: refusal ? 'Not approved' : 'Cancelled before provider dispatch',
        balanceAfterUsdCents: balances.available, updatedAt: new Date(), metadata: JSON.stringify({ ...metadata, cancelled: true, ...(refusal ? { refused: true } : {}) }) })
        .where(eq(billingTransactions.id, intent.id));
      if (refusal) {
        await tx.insert(schema.withdrawalRefusals).values({ reference, refusedBy: refusal.actorId, reason: refusal.reason });
        await queueSecurityEmail(tx, { key: `withdrawal-refused:${reference}`, kind: 'withdrawal_refused', userId, detail: { amountUsdCents: intent.amountUsdCents } });
      }
      return { withdrawalId: withdrawal.id, reference, status: 'cancelled', alreadyCancelled: false };
    });
  }

  async complete(reference: string, data: unknown) {
    if (!/^[a-z0-9_-]{16,50}$/.test(reference)) throw new ConflictException('Invalid transfer reference');
    return this.db.transaction(async tx => {
      await tx.execute(sql`set local lock_timeout = '5s'`);
      await tx.execute(sql`set local statement_timeout = '8s'`);
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`withdrawal:${reference}`}, 0))`);
      const [intent] = await tx.select().from(billingTransactions).where(and(
        eq(billingTransactions.reference, reference), eq(billingTransactions.provider, 'paystack'))).for('update');
      if (!intent) throw new NotFoundException('Reserved withdrawal not found');
      let metadata: any;
      try { metadata = JSON.parse(intent.metadata || '{}'); } catch { metadata = {}; }
      if (intent.type !== 'wallet_withdraw' || metadata.withdrawalVersion !== 2 ||
          metadata.domain !== this.paystack.paymentDomain() || typeof metadata.recipientCode !== 'string') {
        throw new ConflictException('Withdrawal requires historical/provider reconciliation');
      }
      const [withdrawal] = await tx.select().from(billingWithdrawalRequests).where(and(
        eq(billingWithdrawalRequests.transactionId, intent.id), eq(billingWithdrawalRequests.userId, intent.userId),
        eq(billingWithdrawalRequests.paystackTransferReference, reference))).for('update');
      if (!withdrawal || withdrawal.amountUsdCents !== intent.amountUsdCents ||
          withdrawal.amountNgnKobo !== intent.amountNgnKobo || withdrawal.exchangeRateId !== intent.exchangeRateId ||
          withdrawal.bankAccountId !== metadata.bankAccountId ||
          !Number.isInteger(intent.amountUsdCents) || intent.amountUsdCents <= 0) {
        throw new ConflictException('Withdrawal reservation does not match its receipt');
      }
      const expectedStatus = withdrawal.status === 'completed' ? 'completed' : withdrawal.status === 'failed' ? 'failed' :
        withdrawal.status === 'reversed' ? 'reversed' : 'pending';
      if (intent.status !== expectedStatus) throw new ConflictException('Withdrawal status requires reconciliation');
      let transition;
      let refundReconciliation: any;
      try {
        const outcome = verifiedTransferOutcome({ reference, amountKobo: withdrawal.amountNgnKobo,
          recipientCode: metadata.recipientCode, domain: metadata.domain, transferCode: withdrawal.paystackTransferCode }, data);
        transition = withdrawalTransition(withdrawal.status, outcome, withdrawal.amountUsdCents);
        if (metadata.payoutQuote && outcome !== 'success' && transition.changed) {
          refundReconciliation = { policy: WITHDRAWAL_REFUND_POLICY, retainedKobo: 0, retainedUsdCents: 0, refundUsdCents: withdrawal.amountUsdCents };
        }
      } catch { throw new ConflictException('Provider outcome does not match this withdrawal'); }
      if (!transition.changed) return { withdrawalId: withdrawal.id, status: withdrawal.status, alreadyCompleted: true };
      const [wallet] = await tx.select().from(billingWallets).where(eq(billingWallets.userId, intent.userId)).for('update');
      if (!wallet) throw new ConflictException('Withdrawal wallet unavailable');
      let balances;
      try { balances = withdrawalBalances(wallet.balanceUsdCents, wallet.lockedUsdCents, transition); }
      catch { throw new ConflictException('Withdrawal wallet requires reconciliation'); }
      await tx.update(billingWallets).set({ balanceUsdCents: balances.available, lockedUsdCents: balances.locked,
        version: wallet.version + 1, updatedAt: new Date() }).where(eq(billingWallets.id, wallet.id));
      const proof = data as { transfer_code: string };
      await tx.update(billingWithdrawalRequests).set({ status: transition.status,
        paystackTransferCode: proof.transfer_code, processedAt: new Date(), updatedAt: new Date() })
        .where(eq(billingWithdrawalRequests.id, withdrawal.id));
      await tx.update(billingTransactions).set({ status: transition.status as 'completed' | 'failed' | 'reversed',
        balanceAfterUsdCents: balances.available, updatedAt: new Date(),
        metadata: JSON.stringify({ ...metadata, ...(refundReconciliation ? { refundReconciliation } : {}), terminalStatus: transition.status,
          terminalAvailableDelta: transition.availableDelta, terminalLockedDelta: transition.lockedDelta }) })
        .where(eq(billingTransactions.id, intent.id));
      if (metadata.authorityDigest) await queueSecurityEmail(tx, { key: `withdrawal-${transition.status}:${reference}`, kind: transition.status === 'completed' ? 'withdrawal_paid' : 'withdrawal_returned',
        userId: intent.userId, detail: { amountUsdCents: transition.status === 'completed' ? intent.amountUsdCents : refundReconciliation?.refundUsdCents ?? intent.amountUsdCents } });
      return { withdrawalId: withdrawal.id, status: transition.status, alreadyCompleted: false };
    });
  }
}
