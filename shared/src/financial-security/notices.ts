import { randomUUID } from 'crypto';
import { UrgentEmailTransport } from './alerts';
import { FINANCIAL_SECURITY_POLICY as policy } from './policy.config';
import { AuthorityNotice, AuthorityPool } from './postgres-authority';

const MAX_ATTEMPTS = 8;
const usd = (cents: unknown) => `$${(Number(cents) / 100).toFixed(2)}`;
/** Plain facts only: no codes, bank details or account owners. */
export function noticeText(kind: AuthorityNotice, audience: 'actor' | 'security', detail: any, at: Date, environment: 'test' | 'live') {
  const who = audience === 'actor' ? 'You' : 'An administrator', when = `${at.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  const text = {
    payouts_approved: ['Withdrawals approved', `${who} approved ${detail?.count} withdrawal${detail?.count === 1 ? '' : 's'}, ${usd(detail?.totalUsdCents)} in total.`],
    withdrawals_frozen: ['Withdrawals frozen', 'An administrator froze withdrawals. Nothing is sent until they are allowed again.'],
    withdrawals_unfrozen: ['Withdrawals allowed again', 'Two administrators allowed withdrawals again.'],
    withdrawals_resumed: ['Withdrawals are working again', 'The safety checks have been healthy for 5 minutes, so the stop they caused has ended by itself.'],
    withdrawals_lift_requested: ['Your approval is needed to allow withdrawals', `Another administrator asked to allow withdrawals again. Open Security in the Billing administration console and approve within 30 minutes.`],
    paystack_balance_low: ['Paystack balance is too low', 'An approved withdrawal is waiting because the Paystack balance cannot cover it. Add money to Paystack. It is sent automatically while its approval is valid.'],
    payout_unconfirmed: ['A withdrawal result is not confirmed', 'Paystack has not confirmed whether a withdrawal was sent. Its money stays locked and nothing is sent again. Check the transfer in Paystack.'],
    device_registered: ['Approval computer registered', `A computer was registered for ${audience === 'actor' ? 'you' : 'an administrator'}. It can approve withdrawals 48 hours after this, and only with Withdrawal approvals access that is also at least 48 hours old. If this is wrong, remove the computer on the Security page in the Billing administration console.`],
    device_revoked: ['Approval computer removed', `A computer can no longer approve withdrawals for ${audience === 'actor' ? 'you' : 'an administrator'}.`],
  }[kind];
  return { subject: `${environment === 'test' ? '[Test] ' : ''}CRIMFIG: ${text[0]}`,
    text: `${text[1]}\n\nTime: ${when}\n\nIf you did not expect this, freeze withdrawals in the Billing administration console and tell the other administrators right away.` };
}
/** Sends queued notices. A failure is retried later and never touches a payout. */
export class FinancialNoticeWorker {
  constructor(private readonly pool: AuthorityPool, private readonly transport: UrgentEmailTransport,
    private readonly emailOf: (actorId: string) => Promise<string | null>, private readonly environment: 'test' | 'live') {}
  private async query(text: string, values: unknown[] = []) { const db = await this.pool.connect(); try { return await db.query(text, values); } finally { db.release(); } }
  async tick(): Promise<void> {
    const token = randomUUID();
    const { rows } = await this.query(`WITH picked AS (SELECT id FROM financial_authority.notices WHERE state IN ('queued','sending') AND next_attempt_at<=clock_timestamp()
      ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 20)
      UPDATE financial_authority.notices n SET state='sending',attempts=attempts+1,lease_token=$1,next_attempt_at=clock_timestamp()+interval '2 minutes'*power(2,least(n.attempts,6))
      FROM picked WHERE n.id=picked.id RETURNING n.*`, [token]);
    for (const row of rows) {
      let state = 'sent';
      try {
        const recipients = row.audience === 'security' ? [...policy.recipients] : [await this.emailOf(row.actor_id)];
        const message = noticeText(row.kind, row.audience, row.detail, new Date(row.created_at), this.environment);
        if (!recipients.every((recipient): recipient is string => !!recipient)) throw new Error('Recipient unavailable');
        await this.transport.submit({ messageId: row.id, recipient: recipients, ...message });
      } catch { state = row.attempts >= MAX_ATTEMPTS ? 'failed' : 'queued'; }
      await this.query('UPDATE financial_authority.notices SET state=$3,lease_token=NULL WHERE id=$1 AND lease_token=$2', [row.id, token, state]);
    }
  }
}
