import { sql } from 'drizzle-orm';
import { deletionChange, DeletionStepError, type DeletionWork } from '@crimfig/database/schema';

const rows = (r: any): any[] => r.rows ?? r;
/** What Billing deletes. Amounts, dates and references never change. */
export const billingDeletionSteps = (switchOffCard: (token: string) => Promise<void>): Record<string, DeletionWork> => ({
  /** Each card is switched off at Paystack first. If Paystack does not confirm, the card stays and the case stays open. */
  async saved_cards(job) {
    for (const card of rows(await job.db.execute(sql`SELECT id,provider,provider_token FROM billing_saved_cards WHERE user_id=${job.userId}::uuid ORDER BY id`))) {
      if (card.provider !== 'paystack') throw new DeletionStepError('CARD_PROVIDER_UNKNOWN');
      await deletionChange(job, async () => undefined);
      try { await switchOffCard(card.provider_token); } catch { throw new DeletionStepError('PAYSTACK_NOT_CONFIRMED'); }
      await deletionChange(job, tx => tx.execute(sql`DELETE FROM billing_saved_cards WHERE id=${card.id}::uuid AND user_id=${job.userId}::uuid`));
    }
  },
  /** An account we paid to shows who was paid, so it stays, but it cannot be paid again. */
  bank_accounts: job => deletionChange(job, async tx => {
    await tx.execute(sql`DELETE FROM billing_bank_accounts b WHERE b.user_id=${job.userId}::uuid AND NOT EXISTS(SELECT 1 FROM billing_withdrawal_requests w WHERE w.bank_account_id=b.id)`);
    await tx.execute(sql`UPDATE billing_bank_accounts SET recipient_code=NULL,is_default=false,updated_at=clock_timestamp() WHERE user_id=${job.userId}::uuid AND recipient_code IS NOT NULL`);
  }),
  /** `metadata` is text, so it is changed here and not in SQL. */
  payment_details: job => deletionChange(job, async tx => {
    const payments = rows(await tx.execute(sql`SELECT id,metadata FROM billing_transactions WHERE user_id=${job.userId}::uuid AND metadata IS NOT NULL FOR UPDATE`));
    for (const payment of payments) {
      const next = withoutPerson(payment.metadata);
      if (next !== payment.metadata) await tx.execute(sql`UPDATE billing_transactions SET metadata=${next} WHERE id=${payment.id}::uuid`);
    }
    await tx.execute(sql`UPDATE billing_transactions SET ip_address=NULL,user_agent=NULL WHERE user_id=${job.userId}::uuid AND (ip_address IS NOT NULL OR user_agent IS NOT NULL)`);
    // Paystack's saved messages. Our own internal records have other references and are not touched.
    await tx.execute(sql`UPDATE billing_provider_events e SET raw_payload=e.raw_payload #- '{data,customer}' #- '{data,authorization}' #- '{data,ip_address}' #- '{data,log}' #- '{data,metadata}' #- '{data,recipient,email}' #- '{data,recipient,recipient_code}' #- '{data,recipient,metadata}'
      WHERE e.provider='paystack' AND e.reference IN (SELECT x.prefix||t.reference FROM billing_transactions t CROSS JOIN (VALUES('charge.success:'),('transfer.success:'),('transfer.failed:'),('transfer.reversed:')) x(prefix) WHERE t.user_id=${job.userId}::uuid AND t.reference IS NOT NULL
        UNION SELECT x.prefix||w.paystack_transfer_reference FROM billing_withdrawal_requests w CROSS JOIN (VALUES('transfer.success:'),('transfer.failed:'),('transfer.reversed:')) x(prefix) WHERE w.user_id=${job.userId}::uuid AND w.paystack_transfer_reference IS NOT NULL)`);
  }),
});
const PERSONAL = new Set(['expectedemail', 'email', 'billingemail', 'customer', 'checkouturl', 'authorizationurl', 'authorization_url', 'callbackurl', 'ip', 'ipaddress', 'ip_address', 'useragent', 'phone', 'name']);
/** Removes the email, checkout link and device details at any depth. Text that is not JSON is removed whole. */
export function withoutPerson(text: string): string | null {
  const clean = (value: any): any => Array.isArray(value) ? value.map(clean) : value && typeof value === 'object'
    ? Object.fromEntries(Object.entries(value).filter(([key]) => !PERSONAL.has(key.toLowerCase())).map(([key, inner]) => [key, clean(inner)])) : value;
  try { return JSON.stringify(clean(JSON.parse(text))); } catch { return null; }
}
