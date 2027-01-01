import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import * as schema from '@crimfig/database/schema';
import { billingProviderEvents as events, billingTransactions as transactions, billingWallets as wallets, billingWithdrawalHolds as holds, queueSecurityEmail, users } from '@crimfig/database/schema';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { DATABASE_TOKEN } from '../database/database.module';
import { PaystackService } from '../providers/paystack.service';

export const DISPUTE_EVENTS = ['charge.dispute.create', 'charge.dispute.remind', 'charge.dispute.resolve'];
const word = (value: unknown) => typeof value === 'string' && /^[a-z0-9 _-]{1,60}$/i.test(value) ? value : null;

/** PLAN-0200 rule 7. A disputed payment stops that account's withdrawals. Only an administrator can allow them again. */
@Injectable()
export class WithdrawalHoldsService {
  constructor(@Inject(DATABASE_TOKEN) private readonly db: NodePgDatabase<typeof schema>, private readonly paystack: PaystackService) {}

  /** Call only with a notice whose Paystack signature was checked. */
  async dispute(event: any) {
    const data = event.data, reference = data?.transaction?.reference, id = data?.id;
    if (!Number.isSafeInteger(id) || id <= 0 || typeof reference !== 'string' || !/^[a-zA-Z0-9._=-]{1,200}$/.test(reference) || (data.domain ?? data.transaction?.domain) !== this.paystack.paymentDomain()) throw new BadRequestException('Invalid dispute event');
    const disputeId = String(id), closed = event.event === 'charge.dispute.resolve', status = word(data.status) ?? 'unknown', resolution = word(data.resolution);
    await this.db.transaction(async tx => {
      await tx.execute(sql`set local lock_timeout = '5s'`); await tx.execute(sql`set local statement_timeout = '8s'`);
      await tx.insert(events).values({ provider: 'paystack', reference: `${event.event}:${disputeId}`, eventType: event.event, rawPayload: event, processed: true, processedAt: new Date() }).onConflictDoNothing();
      const [payment] = await tx.select({ userId: transactions.userId }).from(transactions).where(and(eq(transactions.reference, reference), eq(transactions.provider, 'paystack')));
      if (payment) {
        // The same lock a withdrawal takes, so the hold and a new request cannot pass each other.
        await tx.select({ id: wallets.id }).from(wallets).where(eq(wallets.userId, payment.userId)).for('update');
        const [placed] = await tx.insert(holds).values({ userId: payment.userId, disputeId, reference, disputeStatus: status, resolution }).onConflictDoNothing().returning({ id: holds.id });
        if (placed) await queueSecurityEmail(tx, { key: `withdrawals-held:${disputeId}`, kind: 'withdrawals_held', userId: payment.userId });
        else await tx.update(holds).set({ disputeStatus: status, ...(resolution ? { resolution } : {}), updatedAt: new Date() }).where(eq(holds.disputeId, disputeId));
      }
      await queueSecurityEmail(tx, closed ? { key: `dispute-closed:${disputeId}`, kind: 'dispute_closed', userId: null, detail: { reference, resolution: resolution ?? status } }
        : { key: `dispute-opened:${disputeId}`, kind: 'dispute_opened', userId: null, detail: { reference, held: payment ? 1 : 0 } });
    });
  }
  async open(actorId: string) {
    const rows = await this.db.select({ hold: holds, ownerEmail: users.email }).from(holds).innerJoin(users, eq(users.id, holds.userId)).where(isNull(holds.liftedAt)).orderBy(holds.placedAt).limit(100);
    return rows.map(({ hold, ownerEmail }) => ({ id: hold.id, ownerEmail, reference: hold.reference, disputeId: hold.disputeId, disputeStatus: hold.disputeStatus, resolution: hold.resolution, placedAt: hold.placedAt, own: hold.userId === actorId }));
  }
  async lift(actorId: string, id: string, reason: string) {
    return this.db.transaction(async tx => {
      await tx.execute(sql`set local lock_timeout = '5s'`);
      const [hold] = await tx.select().from(holds).where(eq(holds.id, id)).for('update');
      if (!hold) throw new NotFoundException('Hold not found');
      if (hold.userId === actorId) throw new ConflictException('Another administrator must decide on your own account');
      if (hold.liftedAt) throw new ConflictException('This hold was already lifted');
      await tx.update(holds).set({ liftedAt: new Date(), liftedBy: actorId, liftReason: reason, updatedAt: new Date() }).where(eq(holds.id, id));
      const [other] = await tx.select({ id: holds.id }).from(holds).where(and(eq(holds.userId, hold.userId), isNull(holds.liftedAt))).limit(1);
      if (!other) await queueSecurityEmail(tx, { key: `withdrawals-released:${id}`, kind: 'withdrawals_released', userId: hold.userId });
      return { id, lifted: true, stillHeld: !!other };
    });
  }
}
