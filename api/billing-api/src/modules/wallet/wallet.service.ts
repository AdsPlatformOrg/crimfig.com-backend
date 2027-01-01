import { Injectable, Inject, NotFoundException, BadRequestException, UnauthorizedException, ForbiddenException, Logger, ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { DATABASE_TOKEN } from '../database/database.module';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '@crimfig/database/schema';
import { billingWallets, billingTransactions, billingSavedCards } from '@crimfig/database/schema';
import { eq, sql, and, gt, inArray, or } from 'drizzle-orm';
import { CrimfigRateService } from '../exchange-rate/crimfig-rate.service';
import { koboFor, rateText } from '../exchange-rate/crimfig-rate';
import { CARD_RETURN_TERMS, CHECKOUT_LIFETIME_MS, DEPOSIT_DAY_MS, lateCredit, MAX_DAILY_DEPOSITS_USD_CENTS, MAX_DEPOSIT_USD_CENTS, paidAt } from './funding-rules';
import { createHash } from 'crypto';
import {fundingCallback} from './funding-callback';
import { PaystackService } from '../providers/paystack.service';
import { ProviderRefusedError } from '@crimfig/shared';
import { cardChargeable, cardExpired, declineMessage, directCharge, isUuid, paystackPage } from './saved-card';

@Injectable()
export class WalletService {
  private readonly logger = new Logger(WalletService.name);

  constructor(
    @Inject(DATABASE_TOKEN)
    private readonly db: NodePgDatabase<typeof schema>,
    private readonly rates: CrimfigRateService,
    private readonly paystackService: PaystackService,
  ) {}

  /**
   * Get or automatically initialize a user's wallet
   */
  async getOrCreateWallet(userId: string) {
    const [existing] = await this.db
      .select()
      .from(billingWallets)
      .where(eq(billingWallets.userId, userId))
      .limit(1);

    if (existing) {
      return existing;
    }

    const [created] = await this.db
      .insert(billingWallets)
      .values({
        userId,
        balanceUsdCents: 0,
        lockedUsdCents: 0,
      })
      .onConflictDoNothing({ target: billingWallets.userId })
      .returning();

    if (created) return created;
    const [concurrent] = await this.db.select().from(billingWallets).where(eq(billingWallets.userId, userId)).limit(1);
    if (!concurrent) throw new ServiceUnavailableException('Wallet initialization could not be confirmed');
    return concurrent;
  }

  /**
   * Get wallet balance overview with USD and its naira value at the withdrawal rate.
   * Before the first CrimFig rate only the dollars show, and the naira value is null.
   */
  async getBalance(userId: string) {
    const wallet = await this.getOrCreateWallet(userId);
    const rate = await this.rates.forVisitor(), pay = rate ?? await this.rates.payment();

    const availableUsdCents = wallet.balanceUsdCents;
    const lockedUsdCents = wallet.lockedUsdCents;
    const totalUsdCents = availableUsdCents + lockedUsdCents;

    const availableKobo = rate && koboFor(availableUsdCents, rate.sellMicros), totalKobo = rate && koboFor(totalUsdCents, rate.sellMicros);

    return {
      userId,
      usd: {
        availableCents: availableUsdCents,
        availableAmount: availableUsdCents / 100,
        lockedCents: lockedUsdCents,
        lockedAmount: lockedUsdCents / 100,
        totalCents: totalUsdCents,
        totalAmount: totalUsdCents / 100,
      },
      ngnEquivalent: rate && {
        availableKobo,
        availableAmount: availableKobo! / 100,
        totalKobo,
        totalAmount: totalKobo! / 100,
        exchangeRate: rate.sell,
        rateSource: 'CrimFig rate',
      },
      /** Naira per dollar for adding money. Null only before the first good rate. */
      buyRate: pay?.buy ?? null,
      withdrawalsPaused: !rate,
      updatedAt: wallet.updatedAt,
    };
  }

  /**
   * Initialize a wallet funding session
   */
  async initializeFunding(params: {
    userId: string;
    userEmail: string;
    amountUsd: number;
    requestId: string;
    saveCard?: boolean;
    savedCardId?: string;
    callbackUrl?: string;
    cardReturnTerms?: string;
  }) {
    const usdCents = Math.round(params.amountUsd * 100);
    if (!Number.isFinite(params.amountUsd) || !Number.isSafeInteger(usdCents) || usdCents < 100 || usdCents > 2147483647 ||
        Math.abs(params.amountUsd * 100 - usdCents) > 0.000001) {
      throw new BadRequestException('Funding requires whole USD cents between 100 and 2147483647');
    }
    const reference = this.fundingRequestReference(params.userId, params.requestId);
    const savedCardId = params.savedCardId?.toLowerCase();
    if (savedCardId !== undefined && !isUuid(savedCardId)) throw this.cardUnavailable();
    this.paystackService.paymentDomain(); // Fail before storing intent when key/mode is invalid.
    const callback = new URL(fundingCallback(params.callbackUrl));
    const expectedEmail = params.userEmail.toLowerCase().trim();
    const binding = { amountUsdCents: usdCents, saveCard: params.saveCard === true && !savedCardId, callbackUrl: callback.href, expectedEmail, domain: this.paystackService.paymentDomain(), savedCardId };
    const existing = await this.readFundingRequest(params.userId, params.requestId);
    if (existing) return this.fundingRequestView(existing, binding);
    // Only new deposits need a confirmed email. Payments already started can still be found and finished.
    const [account] = await this.db.select({ confirmed: schema.users.isEmailVerified }).from(schema.users).where(eq(schema.users.id, params.userId)).limit(1);
    if (account?.confirmed !== true) throw new ForbiddenException({ statusCode: 403, code: 'EMAIL_NOT_CONFIRMED', message: 'Confirm your email before you add money.', fundingOutcome: 'not_started' });
    try{this.paystackService.assertFundingConfiguration();}catch(error){
      const data=error instanceof ServiceUnavailableException?error.getResponse():null;
      const code=data&&typeof data==='object'&&'code' in data?String(data.code):'FUNDING_GATEWAY_NOT_READY';
      throw new ServiceUnavailableException({code:['PROVIDER_GATEWAY_NOT_CONFIGURED','PROVIDER_WORKLOAD_NOT_CONFIGURED','PROVIDER_RECEIPT_KEYS_NOT_CONFIGURED'].includes(code)?code:'FUNDING_GATEWAY_NOT_READY',message:'Checkout setup is unavailable. Contact support.',fundingOutcome:'not_started'});
    }
    if (usdCents > MAX_DEPOSIT_USD_CENTS) throw this.overLimit(`You can add up to $${MAX_DEPOSIT_USD_CENTS / 100} at a time.`);
    const {fx,ngnKobo}=await (async()=>{
      try{
        const fx=await this.rates.forPayer(),ngnKobo=fx?koboFor(usdCents,fx.buyMicros):0;
        if(!fx||!Number.isSafeInteger(ngnKobo)||ngnKobo<=0||ngnKobo>2147483647)throw new Error('Invalid quote');
        return {fx,ngnKobo};
      }catch{throw new ServiceUnavailableException({code:'FUNDING_QUOTE_UNAVAILABLE',message:'The CrimFig rate is not available, so this payment did not start. Try again later.',fundingOutcome:'not_started'});}
    })();
    const claim = await this.db.transaction(async tx => {
      await tx.execute(sql`set local lock_timeout = '5s'`);
      await tx.execute(sql`set local statement_timeout = '8s'`);
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`funding-request:${reference}`}, 0))`);
      const [prior] = await tx.select().from(billingTransactions).where(eq(billingTransactions.reference, reference)).for('update');
      if (prior) {
        if (prior.userId !== params.userId || prior.type !== 'wallet_fund' || prior.provider !== 'paystack') throw new ConflictException('Funding request requires reconciliation');
        this.fundingRequestView(prior, binding); return { intent: prior, created: false, card: null }; }
      // One person's new checkouts are counted one at a time, so requests that arrive together cannot pass the limit.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`funding-limit:${params.userId}`}, 0))`);
      const since = new Date(Date.now() - DEPOSIT_DAY_MS);
      const [day] = await tx.select({ cents: sql<string>`coalesce(sum(coalesce(${billingTransactions.grossAmountUsdCents}, ${billingTransactions.amountUsdCents})), 0)` }).from(billingTransactions)
        .where(and(eq(billingTransactions.userId, params.userId), eq(billingTransactions.type, 'wallet_fund'), inArray(billingTransactions.status, ['pending', 'completed']),
          or(gt(billingTransactions.createdAt, since), and(eq(billingTransactions.status, 'completed'), gt(billingTransactions.updatedAt, since)))));
      const left = MAX_DAILY_DEPOSITS_USD_CENTS - Number(day.cents);
      if (usdCents > left) throw this.overLimit(`You can add up to $${MAX_DAILY_DEPOSITS_USD_CENTS / 100} in 24 hours, counting checkouts you have not paid. ${left > 0 ? `You can add $${(left / 100).toFixed(2)} more now.` : 'Try again tomorrow.'}`);
      const card = savedCardId ? await this.chargeableCard(tx, params.userId, savedCardId) : null;
      const quoteExpiresAt = new Date(Date.now() + CHECKOUT_LIFETIME_MS).toISOString();
      const [intent] = await tx.insert(billingTransactions).values({
        userId: params.userId, type: 'wallet_fund', status: 'pending', provider: 'paystack', reference,
        amountUsdCents: usdCents, amountNgnKobo: ngnKobo, exchangeRateId: fx.rateId,
        exchangeRateNumeric: rateText(fx.buyMicros),
        metadata: JSON.stringify({ fundingVersion: 2, expectedEmail: card?.email ?? expectedEmail, saveCard: binding.saveCard, quoteExpiresAt,
          ...(params.cardReturnTerms === CARD_RETURN_TERMS ? { cardReturnTerms: CARD_RETURN_TERMS } : {}),
          fundingRequestId: params.requestId.toLowerCase(), initialization: { state: 'started', ...binding },
          description: `Fund Wallet $${(usdCents / 100).toFixed(2)} USD` }),
      }).returning();
      return { intent, created: true, card };
    }, { isolationLevel: 'read committed' });
    if (!claim.created) return this.fundingRequestView(claim.intent, binding);
    if (claim.card) return this.chargeSavedCard(claim.intent, claim.card, params.requestId, callback.href);
    // Only the transaction that created the durable claim may call initialize. No replay/lease expiry.
    try {
      const session = await this.paystackService.initializeTransaction({
        email: params.userEmail, amountKobo: ngnKobo, reference, callbackUrl: callback.href,
        metadata: { transactionId: claim.intent.id, userId: params.userId, usdCents },
      });
      const checkoutUrl = paystackPage(session.authorization_url);
      if (session.reference !== reference || !session.access_code) throw new Error('Invalid checkout acknowledgement');
      const recorded = await this.recordCheckout(claim.intent.id, checkoutUrl);
      return this.fundingRequestView(recorded, binding);
    } catch {
      throw new ServiceUnavailableException({ message: 'Checkout could not be confirmed. Check this payment or retry the same request.',code:'FUNDING_INITIALIZATION_UNCONFIRMED',fundingOutcome:'unknown',
        requestId: params.requestId.toLowerCase(), reference, transactionId: claim.intent.id });
    }
  }

  /** Keeps the Paystack page for this payment, so a reload or another server continues the same one. */
  private recordCheckout(transactionId: string, checkoutUrl: string) {
    return this.db.transaction(async tx => {
      const current = await this.lockFunding(tx, transactionId);
      if (!current) throw new ConflictException('Funding intent requires reconciliation');
      const metadata = JSON.parse(current.metadata || '{}');
      const saved = JSON.stringify({ ...metadata, initialization: { ...metadata.initialization, state: 'ready', checkoutUrl } });
      await tx.update(billingTransactions).set({ metadata: saved, updatedAt: new Date() }).where(eq(billingTransactions.id, current.id));
      return { ...current, metadata: saved };
    }, { isolationLevel: 'read committed' });
  }
  private async lockFunding(tx: any, transactionId: string): Promise<typeof billingTransactions.$inferSelect | undefined> {
    await tx.execute(sql`set local lock_timeout = '5s'`);
    await tx.execute(sql`set local statement_timeout = '8s'`);
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`wallet-fund:${transactionId}`}, 0))`);
    const [row] = await tx.select().from(billingTransactions).where(eq(billingTransactions.id, transactionId)).for('update');
    return row;
  }

  /** Another person's card gets the same answer as a card that does not exist. */
  private cardUnavailable() {
    return new BadRequestException({ statusCode: 400, code: 'SAVED_CARD_UNAVAILABLE', message: 'This saved card cannot be used. Choose another card. Nothing was charged.', fundingOutcome: 'not_started' });
  }
  /** Call while holding this person's funding limit lock, so two requests cannot both pass the unclear payment check. */
  private async chargeableCard(tx: any, userId: string, savedCardId: string) {
    const [card] = await tx.select().from(billingSavedCards).where(and(eq(billingSavedCards.id, savedCardId), eq(billingSavedCards.userId, userId)));
    if (!cardChargeable(card)) throw this.cardUnavailable();
    if (cardExpired(card)) throw new BadRequestException({ statusCode: 400, code: 'SAVED_CARD_EXPIRED', message: 'This saved card has expired. Choose another card. Nothing was charged.', fundingOutcome: 'not_started' });
    const recent = await tx.select().from(billingTransactions).where(and(eq(billingTransactions.userId, userId), eq(billingTransactions.type, 'wallet_fund'),
      eq(billingTransactions.status, 'pending'), gt(billingTransactions.createdAt, new Date(Date.now() - CHECKOUT_LIFETIME_MS))));
    if (recent.some((row: typeof billingTransactions.$inferSelect) => {
      const metadata = JSON.parse(row.metadata || '{}');
      return directCharge(metadata) && metadata.initialization.savedCardId === savedCardId;
    })) throw new ConflictException({ statusCode: 409, code: 'SAVED_CARD_BUSY', message: 'We are still checking your last payment with this card. Check it in Transactions, use another card, or try again in 30 minutes.', fundingOutcome: 'not_started' });
    return { email: card.billingEmail.toLowerCase().trim(), authorizationCode: card.providerToken };
  }
  /**
   * Only the request that wrote the pending payment gets here, so each request ID is sent to Paystack at most once.
   * The result always comes from a lookup. An unclear answer stays pending and is never sent again.
   */
  private async chargeSavedCard(intent: typeof billingTransactions.$inferSelect, card: { email: string; authorizationCode: string }, requestId: string, callbackUrl: string) {
    const reference = intent.reference!;
    let refused = false, bankCheck = false;
    try {
      const charge = await this.paystackService.chargeAuthorization({ email: card.email, amountKobo: intent.amountNgnKobo!, authorizationCode: card.authorizationCode, reference, callbackUrl,
        metadata: { transactionId: intent.id, userId: intent.userId, usdCents: intent.amountUsdCents } });
      if (charge?.paused === true) {
        bankCheck = true;
        if (charge.reference !== reference) throw new Error('Bank check does not match this payment');
        await this.recordCheckout(intent.id, paystackPage(charge.authorization_url));
      }
    } catch (error) { refused = error instanceof ProviderRefusedError; }
    if (!bankCheck) try {
      const data = await this.paystackService.verifyTransaction(reference).catch(() => null);
      if (data?.reference === reference && data.status === 'success') await this.completeSuccessfulFunding(intent.id, data);
      else if (data ? data.reference === reference && data.status === 'failed' : refused) await this.markDeclined(intent.id, data?.gateway_response);
    } catch { this.logger.warn('Saved card payment is not confirmed yet; it will be looked up again'); }
    return this.recoverFundingRequest(intent.userId, requestId);
  }
  /** Returns the payment as it is now. A payment that was credited meanwhile is left alone. */
  private markDeclined(transactionId: string, gatewayResponse?: unknown) {
    return this.db.transaction(async tx => {
      const row = await this.lockFunding(tx, transactionId);
      if (!row || row.status !== 'pending' || !directCharge(JSON.parse(row.metadata || '{}'))) return row;
      const [failed] = await tx.update(billingTransactions).set({ status: 'failed', failureReason: declineMessage(gatewayResponse), updatedAt: new Date() })
        .where(eq(billingTransactions.id, row.id)).returning();
      return failed;
    }, { isolationLevel: 'read committed' });
  }

  private overLimit(message: string) {
    return new BadRequestException({ statusCode: 400, code: 'FUNDING_LIMIT', message, fundingOutcome: 'not_started' });
  }
  /** Checkouts made before PLAN-0200 have no saved end time. They get the same 30 minutes. */
  private quoteExpiry(intent: typeof billingTransactions.$inferSelect, metadata: any) {
    const saved = Date.parse(metadata?.quoteExpiresAt ?? '');
    return Number.isFinite(saved) ? saved : intent.createdAt.getTime() + CHECKOUT_LIFETIME_MS;
  }

  private fundingRequestReference(userId: string, requestId: string) {
    if (typeof requestId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) {
      throw new BadRequestException('A UUID v4 funding request ID is required');
    }
    return `crimfig-fund-${createHash('sha256').update(`${userId.toLowerCase()}:${requestId.toLowerCase()}`).digest('hex')}`;
  }

  private async readFundingRequest(userId: string, requestId: string) {
    const reference = this.fundingRequestReference(userId, requestId);
    const [intent] = await this.db.select().from(billingTransactions)
      .where(and(eq(billingTransactions.reference, reference), eq(billingTransactions.userId, userId),
        eq(billingTransactions.type, 'wallet_fund'), eq(billingTransactions.provider, 'paystack'))).limit(1);
    if (intent) {
      let metadata: any;
      try { metadata = JSON.parse(intent.metadata || '{}'); } catch { throw new ConflictException('Funding request requires reconciliation'); }
      if (metadata?.fundingRequestId !== requestId.toLowerCase()) throw new ConflictException('Funding request identity requires reconciliation');
    }
    return intent;
  }

  private fundingRequestView(intent: typeof billingTransactions.$inferSelect, binding?: Record<string, unknown>) {
    let metadata: any;
    try { metadata = JSON.parse(intent.metadata || '{}'); } catch { throw new ConflictException('Funding request requires reconciliation'); }
    const initialization = metadata.initialization;
    if (metadata.fundingVersion !== 2 || !metadata.fundingRequestId ||
        intent.reference !== this.fundingRequestReference(intent.userId, metadata.fundingRequestId) ||
        !Number.isSafeInteger(intent.amountUsdCents) || intent.amountUsdCents < 100 || intent.amountUsdCents > 2147483647 ||
        initialization?.amountUsdCents !== (metadata.lateCredit?.quotedUsdCents ?? intent.amountUsdCents) || !Number.isSafeInteger(intent.amountNgnKobo) || intent.amountNgnKobo! <= 0 || !['started', 'ready'].includes(initialization?.state) ||
        (binding && Object.entries(binding).some(([key, value]) => initialization[key] !== value))) {
      throw new ConflictException('Funding request ID is already bound to different payment details or requires reconciliation');
    }
    const declined = intent.status === 'failed' && directCharge(metadata);
    if (!['pending', 'completed'].includes(intent.status) && !declined) throw new ConflictException('Funding request requires reconciliation');
    let authorizationUrl: string | undefined;
    const quoteExpiresAt = this.quoteExpiry(intent, metadata), expired = intent.status === 'pending' && quoteExpiresAt <= Date.now();
    if (intent.status === 'pending' && initialization.state === 'ready' && !expired) {
      if (initialization.domain !== this.paystackService.paymentDomain()) throw new ConflictException('Stored checkout belongs to a different payment mode');
      try { authorizationUrl = paystackPage(initialization.checkoutUrl); } catch { throw new ConflictException('Stored checkout requires reconciliation'); }
    }
    return { status: intent.status, requestId: metadata.fundingRequestId, reference: intent.reference,
      transactionId: intent.id, amountUsd: intent.amountUsdCents / 100, amountNgn: intent.amountNgnKobo! / 100,
      rate: Number(intent.exchangeRateNumeric), quoteExpiresAt: new Date(quoteExpiresAt).toISOString(), expired,
      checkoutReady: Boolean(authorizationUrl), ...(authorizationUrl ? { authorizationUrl } : {}),
      ...(initialization.savedCardId ? { savedCard: true, bankCheck: Boolean(authorizationUrl) } : {}), ...(declined ? { message: intent.failureReason } : {}) };
  }

  async recoverFundingRequest(userId: string, requestId: string) {
    const intent = await this.readFundingRequest(userId, requestId);
    if (!intent) throw new NotFoundException('Funding request not found for this account');
    return this.fundingRequestView(intent);
  }

  /** Owner-scoped read followed by server verification; pending/unknown is never a failed payment. */
  async verifyFunding(reference: string, userId: string) {
    if (!userId) throw new UnauthorizedException('Authenticated owner required');
    const [tx] = await this.db.select().from(billingTransactions)
      .where(and(eq(billingTransactions.reference, reference), eq(billingTransactions.userId, userId),
        eq(billingTransactions.type, 'wallet_fund'), eq(billingTransactions.provider, 'paystack'))).limit(1);
    if (!tx) throw new NotFoundException('Funding reference not found');
    if (tx.status === 'completed') return { status: 'already_completed', transaction: tx };
    const direct = directCharge(JSON.parse(tx.metadata || '{}'));
    const failed = (row: typeof tx) => ({ status: 'failed', reference, transactionId: row.id, message: row.failureReason });
    if (tx.status === 'failed' && direct) return failed(tx);
    if (tx.status !== 'pending') throw new ConflictException('Funding status requires reconciliation');
    const data = await this.paystackService.verifyTransaction(reference);
    if (data.reference !== reference) throw new ConflictException('Provider reference does not match funding intent');
    if (data.status === 'failed' && direct) {
      const row = await this.markDeclined(tx.id, data.gateway_response);
      if (row?.status === 'failed') return failed(row);
      if (row?.status === 'completed') return { status: 'already_completed', transaction: row };
    }
    if (data.status !== 'success') return { status: 'pending', reference, transactionId: tx.id };
    return { status: 'completed', transaction: await this.completeSuccessfulFunding(tx.id, data) };
  }

  /** The ONLY funding credit boundary, shared by owner verification and signed webhooks. */
  async completeSuccessfulFunding(transactionId: string, data: any) {
    const completed = await this.db.transaction(async tx => {
      await tx.execute(sql`set local lock_timeout = '5s'`);
      await tx.execute(sql`set local statement_timeout = '8s'`);
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`wallet-fund:${transactionId}`}, 0))`);
      const [intent] = await tx.select().from(billingTransactions).where(eq(billingTransactions.id, transactionId)).for('update');
      if (!intent) throw new NotFoundException('Funding transaction not found');
      let metadata: any;
      try { metadata = JSON.parse(intent.metadata || '{}'); } catch { throw new ConflictException('Funding metadata requires reconciliation'); }
      let providerMetadata = data?.metadata;
      if (typeof providerMetadata === 'string') { try { providerMetadata = JSON.parse(providerMetadata); } catch { providerMetadata = null; } }
      if (intent.type !== 'wallet_fund' || intent.provider !== 'paystack' || data?.status !== 'success' ||
          !intent.reference || data.reference !== intent.reference || data.currency !== 'NGN' || data.domain !== this.paystackService.paymentDomain() ||
          !Number.isSafeInteger(data.amount) || data.amount <= 0 || data.amount !== intent.amountNgnKobo ||
          !Number.isSafeInteger(intent.amountUsdCents) || intent.amountUsdCents <= 0 || intent.amountUsdCents > 2147483647 ||
          (providerMetadata?.userId && providerMetadata.userId !== intent.userId) ||
          (providerMetadata?.transactionId && providerMetadata.transactionId !== intent.id) ||
          (metadata.fundingVersion === 2 && (providerMetadata?.userId !== intent.userId || providerMetadata?.transactionId !== intent.id ||
            data.customer?.email?.toLowerCase().trim() !== metadata.expectedEmail))) {
        throw new ConflictException('Provider payment does not match the stored funding intent');
      }
      const key = `wallet-fund:v2:${intent.id}`;
      if (intent.status === 'completed') return intent; // Legacy completed rows never receive another credit.
      // Paystack's proof that the money arrived wins over an earlier failed result for a saved card.
      const open = intent.status === 'pending' || (intent.status === 'failed' && directCharge(metadata));
      if (metadata.fundingVersion !== 2 || !open || (intent.idempotencyKey && intent.idempotencyKey !== key)) {
        throw new ConflictException('Funding status requires reconciliation');
      }
      await tx.insert(billingWallets).values({ userId: intent.userId, balanceUsdCents: 0, lockedUsdCents: 0 }).onConflictDoNothing({ target: billingWallets.userId });
      const [wallet] = await tx.select().from(billingWallets).where(eq(billingWallets.userId, intent.userId)).for('update');
      const now = Date.now(), paid = paidAt(data, now);
      const late = paid > this.quoteExpiry(intent, metadata) ? lateCredit(data.amount, intent.amountUsdCents, await this.rates.lastGood(tx)) : null;
      const credited = late?.amountUsdCents ?? intent.amountUsdCents;
      const balance = wallet?.balanceUsdCents + credited;
      if (!wallet || !Number.isInteger(wallet.balanceUsdCents) || wallet.balanceUsdCents < 0 || !Number.isSafeInteger(balance) || balance > 2147483647) {
        throw new ConflictException('Wallet balance requires reconciliation or exceeds its limit');
      }
      await tx.update(billingWallets).set({ balanceUsdCents: balance, version: sql`${billingWallets.version} + 1`, updatedAt: new Date() })
        .where(eq(billingWallets.userId, intent.userId));
      const [record] = await tx.update(billingTransactions).set({ status: 'completed', idempotencyKey: key, failureReason: null,
        balanceBeforeUsdCents: wallet.balanceUsdCents, balanceAfterUsdCents: balance, updatedAt: new Date(),
        // The deposit now carries the rate it was really credited at. The quote stays in the gross amount and metadata.
        ...(late ? { amountUsdCents: credited, grossAmountUsdCents: intent.amountUsdCents, exchangeRateId: late.rate.rateId, exchangeRateNumeric: rateText(late.rate.buyMicros) } : {}),
        metadata: JSON.stringify({ ...metadata, ...(late ? { lateCredit: { quotedUsdCents: intent.amountUsdCents, quotedRateId: intent.exchangeRateId, paidAt: new Date(paid).toISOString() } } : {}), fundingCompletion: { version: 2, reference: data.reference, currency: data.currency,
          domain: data.domain, amountNgnKobo: data.amount } }),
      }).where(eq(billingTransactions.id, intent.id)).returning();
      return record;
    }, { isolationLevel: 'read committed' });
    // Card storage is separate from money. A storage failure cannot roll back or repeat a credit.
    await this.saveFundingCard(completed, data);
    return completed;
  }

  private async saveFundingCard(intent: typeof billingTransactions.$inferSelect, data: any) {
    let metadata: any;
    try { metadata = JSON.parse(intent.metadata || '{}'); } catch { return; }
    const auth = data.authorization;
    if (metadata.saveCard !== true || auth?.reusable !== true || auth.channel !== 'card' ||
        typeof auth.authorization_code !== 'string' || !auth.authorization_code || typeof auth.signature !== 'string' || !auth.signature ||
        !/^\d{4}$/.test(auth.last4 || '') || !/^(0?[1-9]|1[0-2])$/.test(auth.exp_month || '') || !/^\d{4}$/.test(auth.exp_year || '')) return;
    try {
      await this.db.transaction(async tx => {
        await tx.execute(sql`set local lock_timeout = '5s'`);
        await tx.execute(sql`set local statement_timeout = '8s'`);
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`funding-card:${intent.userId}`}, 0))`);
        const [existing] = await tx.select().from(billingSavedCards)
          .where(and(eq(billingSavedCards.userId, intent.userId), eq(billingSavedCards.provider, 'paystack'), eq(billingSavedCards.signature, auth.signature)));
        const details = { providerToken: auth.authorization_code, last4: auth.last4, expMonth: auth.exp_month, expYear: auth.exp_year,
          cardBrand: (auth.brand || 'card').trim().slice(0, 30), billingEmail: metadata.expectedEmail };
        if (!existing) await tx.insert(billingSavedCards).values({ userId: intent.userId, provider: 'paystack', signature: auth.signature, isDefault: false, ...details });
        // Saved again, for example after the bank renewed it. A repeated older notice must not bring back old details.
        else if (intent.createdAt > existing.updatedAt) await tx.update(billingSavedCards).set({ ...details, updatedAt: new Date() }).where(eq(billingSavedCards.id, existing.id));
      }, { isolationLevel: 'read committed' });
    } catch { this.logger.warn('Funding completed; optional card storage needs retry'); }
  }

  // ─── Ecosystem Internal Wallet Methods ────────────────────────────────────────

  async lockFunds(userId: string, amountUsdCents: number, reason: string): Promise<boolean> {
    const wallet = await this.getOrCreateWallet(userId);

    if (wallet.balanceUsdCents < amountUsdCents) {
      throw new BadRequestException('Insufficient wallet balance to lock funds');
    }

    await this.db
      .update(billingWallets)
      .set({
        balanceUsdCents: sql`${billingWallets.balanceUsdCents} - ${amountUsdCents}`,
        lockedUsdCents: sql`${billingWallets.lockedUsdCents} + ${amountUsdCents}`,
        updatedAt: new Date(),
      })
      .where(eq(billingWallets.userId, userId));

    return true;
  }

  async unlockFunds(userId: string, amountUsdCents: number, reason: string): Promise<boolean> {
    await this.db
      .update(billingWallets)
      .set({
        lockedUsdCents: sql`GREATEST(0, ${billingWallets.lockedUsdCents} - ${amountUsdCents})`,
        balanceUsdCents: sql`${billingWallets.balanceUsdCents} + ${amountUsdCents}`,
        updatedAt: new Date(),
      })
      .where(eq(billingWallets.userId, userId));

    return true;
  }

  async deductLockedFunds(userId: string, amountUsdCents: number, description: string): Promise<boolean> {
    await this.db
      .update(billingWallets)
      .set({
        lockedUsdCents: sql`GREATEST(0, ${billingWallets.lockedUsdCents} - ${amountUsdCents})`,
        updatedAt: new Date(),
      })
      .where(eq(billingWallets.userId, userId));

    return true;
  }

  async creditEarnings(userId: string, amountUsdCents: number, description: string): Promise<boolean> {
    await this.getOrCreateWallet(userId);

    await this.db
      .update(billingWallets)
      .set({
        balanceUsdCents: sql`${billingWallets.balanceUsdCents} + ${amountUsdCents}`,
        updatedAt: new Date(),
      })
      .where(eq(billingWallets.userId, userId));

    return true;
  }
}
