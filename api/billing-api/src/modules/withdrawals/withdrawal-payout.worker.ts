import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '@crimfig/database/schema';
import { queueSecurityEmail, withdrawalApproverIds } from '@crimfig/database/schema';
import { FINANCIAL_SECURITY_POLICY as policy } from '@crimfig/shared';
import { sql } from 'drizzle-orm';
import { DATABASE_TOKEN } from '../database/database.module';
import { CardReturnsService } from './card-returns.service';
import { WithdrawalAuthorityClient } from './withdrawal-authority.client';
import { WithdrawalDispatchService } from './withdrawal-dispatch.service';
import { WithdrawalLedgerService } from './withdrawal-ledger.service';

const TICK_MS = 20_000, HOLD_RETRY_MS = 5 * 60_000, UNFINISHED_MS = 2 * 60_000, CHECKS_STOPPED_MS = 10 * 60_000;

/** Sends what admins have approved. It starts only in a release that opens withdrawals, and it cannot approve anything. */
@Injectable()
export class WithdrawalPayoutWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WithdrawalPayoutWorker.name);
  private timer?: ReturnType<typeof setInterval>;
  private busy = false;
  private readonly startedAt = Date.now();
  private readonly retryAt = new Map<string, number>();
  constructor(@Inject(DATABASE_TOKEN) private readonly db: NodePgDatabase<typeof schema>, private readonly authority: WithdrawalAuthorityClient,
    private readonly ledger: WithdrawalLedgerService, private readonly payouts: WithdrawalDispatchService, private readonly cardReturns: CardReturnsService) {}
  onModuleInit() {
    if (!policy.executionEnabled) return;
    this.timer = setInterval(() => void this.tick(), TICK_MS); this.timer.unref();
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }

  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      let approved: string[] = [], checksSeenAt = null as string | null;
      await this.step('Older requests', () => this.ledger.askAgainForOldRequests());
      await this.step('Approved withdrawals', async () => {
        const status = await this.authority.ready(); ({ approved, checksSeenAt } = status);
        const due = status.ready.filter(item => (this.retryAt.get(item.reference) ?? 0) <= Date.now());
        for (const { ownerId, reference } of due) await this.step('Payout', async () => {
          // Wait before retrying a payout that was held, so one bad request cannot fill the audit log.
          this.retryAt.set(reference, Date.now() + HOLD_RETRY_MS);
          await this.payouts.dispatch(ownerId, reference);
        });
      });
      for (const { userId, reference } of await this.ledger.unfinishedPayouts(UNFINISHED_MS)) await this.step('Payout result', () => this.payouts.settle(userId, reference));
      await this.step('Card returns', () => this.cardReturns.settleUnfinished());
      await this.step('Approval reminder', () => this.remind(approved));
      const seen = checksSeenAt as string | null;
      if (Date.now() - Math.max(this.startedAt, seen ? Date.parse(seen) : 0) > CHECKS_STOPPED_MS) await this.step('Checks warning', () =>
        queueSecurityEmail(this.db, { key: `withdrawal-checks-stopped:${new Date().toISOString().slice(0, 13)}`, kind: 'withdrawal_checks_stopped', userId: null }));
      for (const [reference, at] of this.retryAt) if (at < Date.now() - HOLD_RETRY_MS) this.retryAt.delete(reference);
    } catch { this.logger.warn('Withdrawal job could not read its work; it will try again'); }
    finally { this.busy = false; }
  }
  /** One failure never stops the rest of the work. Details stay out of the log. */
  private async step(name: string, work: () => Promise<unknown>) {
    try { await work(); } catch { this.logger.warn(`${name} step failed; it will be tried again`); }
  }
  /** One email per admin per day while requests have waited longer than a day. */
  private async remind(approved: string[]) {
    const { rows } = await this.db.execute(sql`select t.reference, t.user_id from billing_withdrawal_requests w join billing_transactions t on t.id=w.transaction_id
      where w.status='pending' and t.reference like 'wd\\_%' and t.metadata not like '%"confirmAgain":true%' and w.created_at < now() - make_interval(secs => ${policy.approvalReminderMs / 1000})`);
    const waiting = (rows as { reference: string; user_id: string }[]).filter(row => !approved.includes(row.reference));
    if (!waiting.length) return;
    for (const approver of await withdrawalApproverIds(this.db, null)) {
      const count = waiting.filter(row => row.user_id !== approver).length;
      if (count) await queueSecurityEmail(this.db, { key: `approval-reminder:${approver}:${new Date().toISOString().slice(0, 10)}`, kind: 'approval_reminder', userId: approver, detail: { count } });
    }
  }
}
