import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import * as schema from '@crimfig/database/schema';
import { billingCardReturns as returns, billingTransactions as transactions, billingWallets as wallets, queueSecurityEmail, users, withdrawalApproverIds } from '@crimfig/database/schema';
import { and, desc, eq, inArray, lt, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { ownerMoney } from '../../financial-security/money-facts';
import { DATABASE_TOKEN } from '../database/database.module';
import { PaystackService } from '../providers/paystack.service';
import { billingReader } from './billing-reader';
import { cardReturnAmount } from './wallet-sources';
import { WithdrawalAuthorityClient } from './withdrawal-authority.client';
import { withdrawalBalances } from './withdrawal-state';

const RECHECK_MS = 30 * 60_000;
type Row = typeof returns.$inferSelect;

/** PLAN-0200. Unspent money from an international card goes back to that card, in naira, less the Paystack fee. An administrator approves each one. */
@Injectable()
export class CardReturnsService {
  constructor(@Inject(DATABASE_TOKEN) private readonly db: NodePgDatabase<typeof schema>, private readonly paystack: PaystackService, private readonly authority: WithdrawalAuthorityClient) {}
  private view(row: Row) {
    return { id: row.id, depositId: row.depositId, status: row.status, amountUsdCents: row.amountUsdCents, amountNgnKobo: row.amountNgnKobo, feeNgnKobo: row.feeNgnKobo, canCancel: row.status === 'waiting', createdAt: row.createdAt };
  }
  private async lock(tx: any, id: string) {
    await tx.execute(sql`set local lock_timeout = '5s'`); await tx.execute(sql`set local statement_timeout = '8s'`);
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`card-return:${id}`}, 0))`);
  }
  /** What goes back now for this deposit. The whole unspent part goes at once. */
  private async amount(tx: any, userId: string, depositId: string) {
    const money = await ownerMoney(billingReader(tx), userId, this.paystack.paymentDomain()), deposit = money?.sources.cardDeposits().find(d => d.id === depositId);
    if (!money || money.held || !deposit?.acceptedTerms) throw new ConflictException('This deposit cannot be returned to its card. Contact support.');
    const [taken] = await tx.select({ kobo: sql<string>`coalesce(sum(${returns.feeNgnKobo}), 0)` }).from(returns).where(and(eq(returns.depositId, depositId), eq(returns.status, 'completed')));
    const amount = cardReturnAmount(deposit, Number(taken.kobo));
    if (!amount) throw new ConflictException('After the card fee, nothing is left to return');
    return { ...amount, reference: deposit.reference };
  }
  async quote(userId: string, depositId: string) {
    const { reference: _, ...amount } = await this.amount(this.db, userId, depositId);
    return { depositId, ...amount };
  }

  /** Sets the money aside once. The same request ID always gives the same answer. */
  async request(userId: string, input: { requestId: string; depositId: string; amountUsdCents: number; returnKobo: number }) {
    const id = input.requestId.toLowerCase();
    return this.db.transaction(async tx => {
      await this.lock(tx, id);
      const [prior] = await tx.select().from(returns).where(eq(returns.id, id));
      if (prior) {
        if (prior.userId !== userId || prior.depositId !== input.depositId || prior.amountUsdCents !== input.amountUsdCents || prior.amountNgnKobo !== input.returnKobo) throw new ConflictException('This request is already used for another return');
        return this.view(prior);
      }
      const [owner] = await tx.select({ status: users.status, confirmed: users.isEmailVerified }).from(users).where(eq(users.id, userId)).for('share');
      if (owner?.status !== 'ACTIVE' || !owner.confirmed) throw new ConflictException('Account unavailable for a card return');
      const [wallet] = await tx.select().from(wallets).where(eq(wallets.userId, userId)).for('update');
      const amount = await this.amount(tx, userId, input.depositId);
      if (amount.amountUsdCents !== input.amountUsdCents || amount.returnKobo !== input.returnKobo) throw new ConflictException('The amount changed. Check it again.');
      if (!wallet || wallet.balanceUsdCents < amount.amountUsdCents) throw new ConflictException('Insufficient available balance');
      const balances = withdrawalBalances(wallet.balanceUsdCents, wallet.lockedUsdCents, { availableDelta: -amount.amountUsdCents, lockedDelta: amount.amountUsdCents });
      const [entry] = await tx.insert(transactions).values({ userId, type: 'reversal', status: 'pending', provider: 'paystack', reference: `cr_${id}`, amountUsdCents: amount.amountUsdCents, amountNgnKobo: amount.returnKobo,
        balanceBeforeUsdCents: wallet.balanceUsdCents, balanceAfterUsdCents: balances.available,
        metadata: JSON.stringify({ kind: 'card_return', depositId: input.depositId, cardReturnId: id, description: 'Returned to your card' }) }).returning();
      const [row] = await tx.insert(returns).values({ id, userId, depositId: input.depositId, transactionId: entry.id, depositReference: amount.reference,
        amountUsdCents: amount.amountUsdCents, amountNgnKobo: amount.returnKobo, feeNgnKobo: amount.feeKobo }).returning();
      await tx.update(wallets).set({ balanceUsdCents: balances.available, lockedUsdCents: balances.locked, version: wallet.version + 1, updatedAt: new Date() }).where(eq(wallets.id, wallet.id));
      const detail = { amountUsdCents: amount.amountUsdCents };
      await queueSecurityEmail(tx, { key: `card-return-received:${id}`, kind: 'card_return_received', userId, detail });
      for (const approver of await withdrawalApproverIds(tx, userId)) await queueSecurityEmail(tx, { key: `card-return-needed:${id}:${approver}`, kind: 'card_return_needed', userId: approver, detail });
      return this.view(row);
    });
  }
  async list(userId: string) { return (await this.db.select().from(returns).where(eq(returns.userId, userId)).orderBy(desc(returns.createdAt)).limit(50)).map(row => this.view(row)); }
  async cancel(userId: string, id: string) { return this.close(id, 'cancelled', { ownerId: userId }); }
  async refuse(actorId: string, id: string, reason: string) { return this.close(id, 'refused', { actorId, reason }); }

  /** Moves the money once. A return leaves `waiting` or `sending` only here or in `approve`, so it cannot be paid and given back. */
  private async close(id: string, to: 'cancelled' | 'refused' | 'failed' | 'completed', by: { ownerId?: string; actorId?: string; reason?: string; refundId?: string } = {}) {
    return this.db.transaction(async tx => {
      await this.lock(tx, id);
      const [row] = await tx.select().from(returns).where(eq(returns.id, id)).for('update');
      if (!row || (by.ownerId && row.userId !== by.ownerId)) throw new NotFoundException('Card return not found');
      if (row.status === to) return this.view(row);
      if (by.actorId === row.userId) throw new ConflictException('Another administrator must decide on your own card return');
      if (row.status !== (to === 'cancelled' || to === 'refused' ? 'waiting' : 'sending')) throw new ConflictException('This card return was already decided');
      const [entry] = await tx.select().from(transactions).where(eq(transactions.id, row.transactionId)).for('update');
      const [wallet] = await tx.select().from(wallets).where(eq(wallets.userId, row.userId)).for('update');
      if (!wallet || entry?.status !== 'pending' || entry.type !== 'reversal' || entry.amountUsdCents !== row.amountUsdCents) throw new ConflictException('Card return requires reconciliation');
      const balances = withdrawalBalances(wallet.balanceUsdCents, wallet.lockedUsdCents, { availableDelta: to === 'completed' ? 0 : row.amountUsdCents, lockedDelta: -row.amountUsdCents }), now = new Date();
      await tx.update(wallets).set({ balanceUsdCents: balances.available, lockedUsdCents: balances.locked, version: wallet.version + 1, updatedAt: now }).where(eq(wallets.id, wallet.id));
      await tx.update(transactions).set({ status: to === 'completed' ? 'completed' : 'failed', balanceAfterUsdCents: balances.available, updatedAt: now,
        ...(to === 'completed' ? {} : { failureReason: { cancelled: 'Cancelled', refused: 'Not approved', failed: 'Not accepted by the payment provider' }[to] }) }).where(eq(transactions.id, entry.id));
      const [saved] = await tx.update(returns).set({ status: to, updatedAt: now, ...(by.actorId ? { decidedBy: by.actorId, decidedAt: now, refuseReason: by.reason } : {}), ...(by.refundId ? { providerRefundId: by.refundId } : {}) }).where(eq(returns.id, id)).returning();
      const kind = { cancelled: null, refused: 'card_return_refused', failed: 'card_return_failed', completed: 'card_return_sent' }[to] as 'card_return_refused' | 'card_return_failed' | 'card_return_sent' | null;
      if (kind) await queueSecurityEmail(tx, { key: `${kind}:${id}`, kind, userId: row.userId, detail: { amountUsdCents: row.amountUsdCents } });
      return this.view(saved);
    });
  }

  /** The gateway checks the approver, the deposit and the amount again before it asks Paystack. */
  async approve(actorId: string, id: string) {
    await this.db.transaction(async tx => {
      await this.lock(tx, id);
      const [row] = await tx.select().from(returns).where(eq(returns.id, id)).for('update');
      if (!row) throw new NotFoundException('Card return not found');
      if (row.userId === actorId) throw new ConflictException('Another administrator must decide on your own card return');
      if (row.status !== 'waiting') throw new ConflictException('This card return was already decided');
      if ((await ownerMoney(billingReader(tx), row.userId, this.paystack.paymentDomain()))?.held) throw new ConflictException('This account has an open dispute. Decide on that first.');
      await tx.update(returns).set({ status: 'sending', decidedBy: actorId, decidedAt: new Date(), updatedAt: new Date() }).where(eq(returns.id, id));
    });
    return this.settle(id);
  }
  /** Safe to repeat: the gateway asks Paystack for a refund once and then only looks it up. */
  async settle(id: string) {
    const [row] = await this.db.update(returns).set({ updatedAt: new Date() }).where(and(eq(returns.id, id), eq(returns.status, 'sending'))).returning();
    if (!row) return null;
    const result = await this.authority.sendCardReturn(id).catch(() => null);
    if (result?.state === 'refused' || (result?.state === 'accepted' && result.refundStatus === 'failed')) return this.close(id, 'failed');
    if (result?.state === 'accepted' && result.refundStatus === 'processed') return this.close(id, 'completed', { refundId: result.refundId! });
    return this.view(row);
  }
  /** Looks again now and then. Paystack's own notice normally comes first. */
  async settleUnfinished() {
    const rows = await this.db.select({ id: returns.id }).from(returns).where(and(eq(returns.status, 'sending'), lt(returns.updatedAt, new Date(Date.now() - RECHECK_MS)))).orderBy(returns.updatedAt).limit(10);
    for (const { id } of rows) await this.settle(id);
  }
  /** A signed refund notice only says when to look. The result always comes from the gateway. */
  async noticed(depositReference: string) {
    for (const { id } of await this.db.select({ id: returns.id }).from(returns).where(and(eq(returns.depositReference, depositReference), eq(returns.status, 'sending')))) await this.settle(id);
  }
  async queue(actorId: string) {
    const rows = await this.db.select({ row: returns, ownerEmail: users.email }).from(returns).innerJoin(users, eq(users.id, returns.userId)).where(inArray(returns.status, ['waiting', 'sending'])).orderBy(returns.createdAt).limit(100);
    return rows.map(({ row, ownerEmail }) => ({ ...this.view(row), ownerEmail, depositReference: row.depositReference, own: row.userId === actorId }));
  }
}
