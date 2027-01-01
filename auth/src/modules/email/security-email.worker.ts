import { randomUUID } from 'crypto';
import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { and, eq, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '@crimfig/database/schema';
import { FINANCIAL_SECURITY_POLICY } from '@crimfig/shared';
import { config } from '../../config/config';
import { DATABASE_TOKEN } from '../database/database.module';
import { DELETION_POLICY, OWNER_LINK_PURPOSE } from '../account-deletion/deletion-policy';
import { CONFIRM_EMAIL_LIFETIME } from './confirm-email';
import { EmailService } from './email.service';

const MAX_ATTEMPTS = 10;
/** Sends saved security emails. Several Auth instances can run it: each row is leased to one at a time. */
@Injectable()
export class SecurityEmailWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SecurityEmailWorker.name);
  private timer?: ReturnType<typeof setInterval>;
  private busy = false;
  private readonly jwt = new JwtService({});
  constructor(@Inject(DATABASE_TOKEN) private readonly db: NodePgDatabase<typeof schema>, private readonly email: EmailService) {}
  onModuleInit() {
    if (config.NODE_ENV === 'test') return;
    this.timer = setInterval(() => void this.tick(), 15_000); this.timer.unref();
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try { await this.dispatch(); } catch { this.logger.warn('Security emails could not be read; they stay saved'); } finally { this.busy = false; }
  }
  async dispatch() {
    const token = randomUUID(), { securityEmails, users } = schema;
    const { rows } = await this.db.execute(sql`with due as (select id from security_email_outbox where state in ('queued','sending') and next_attempt_at<=now()
      order by created_at for update skip locked limit 25)
      update security_email_outbox o set state='sending', attempts=attempts+1, lease_token=${token}::uuid, next_attempt_at=now()+interval '1 minute'*power(2,least(o.attempts,8))
      from due where o.id=due.id returning o.id,o.kind,o.user_id,o.detail,o.attempts,o.created_at`);
    for (const row of rows as any[]) {
      let accepted = false;
      try {
        if (row.kind === 'confirm_email') accepted = await this.sendConfirmEmail(row.user_id);
        else if (row.kind === 'deletion_confirm') accepted = await this.sendDeletionLink(row.user_id, String(row.detail.caseId));
        else {
          const recipients = row.user_id === null ? FINANCIAL_SECURITY_POLICY.recipients
            : (await this.db.select({ email: users.email }).from(users).where(eq(users.id, row.user_id))).map(user => user.email);
          accepted = await this.email.sendSecurityNotice(recipients, row.kind, row.detail, new Date(row.created_at));
        }
      } catch { /* Tried again below. */ }
      await this.db.update(securityEmails).set({ state: accepted ? 'sent' : row.attempts >= MAX_ATTEMPTS ? 'failed' : 'queued', leaseToken: null, ...(accepted ? { sentAt: new Date() } : {}) })
        .where(and(eq(securityEmails.id, row.id), eq(securityEmails.leaseToken, token)));
    }
  }
  private async sendDeletionLink(userId: string, caseId: string): Promise<boolean> {
    const { rows: [row] } = await this.db.execute(sql`select u.email from account_deletion_cases c join users u on u.id=c.user_id where c.id=${caseId}::uuid and c.user_id=${userId}::uuid and c.state='waiting_for_owner' and u.status<>'DELETED'`) as any;
    if (!row) return true; // Already confirmed or closed.
    const token = this.jwt.sign({ sub: userId, email: row.email, caseId, purpose: OWNER_LINK_PURPOSE }, { secret: config.JWT.ACCESS_SECRET, expiresIn: DELETION_POLICY.ownerLinkLifetime });
    return this.email.sendDeletionLink({ email: row.email }, token);
  }
  /** The link is made as the email is sent, so it is never saved and its 24 hours start then. */
  private async sendConfirmEmail(userId: string): Promise<boolean> {
    const { users } = schema;
    const [user] = await this.db.select({ email: users.email, status: users.status, confirmed: users.isEmailVerified }).from(users).where(eq(users.id, userId));
    if (!user || user.confirmed || user.status === 'DELETED') return true; // Nothing left to send.
    const token = this.jwt.sign({ sub: userId, email: user.email, purpose: 'email_verify' }, { secret: config.JWT.ACCESS_SECRET, expiresIn: CONFIRM_EMAIL_LIFETIME });
    return this.email.sendVerificationEmail({ email: user.email }, token);
  }
}
