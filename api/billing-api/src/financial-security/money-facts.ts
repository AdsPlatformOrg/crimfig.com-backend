/** Read-only money facts, shared by the gateway and the evidence worker so both use one definition of available money. */
export interface OwnerMoney { balanceUsdCents: number; lockedUsdCents: number; clearedUsdCents: number; thisPendingUsdCents: number; metadata: any }
interface Reader { query(text: string, values?: unknown[]): Promise<{ rows: any[] }> }

/** Only money with an identified origin counts: deposits confirmed by a signed Paystack notice for this environment, and
 * publisher earnings released by two reviewers. Credits, rewards and refunds do not count. Other waiting withdrawals are taken off. */
export async function ownerMoney(db: Reader, userId: string, environment: string, reference = ''): Promise<OwnerMoney | null> {
  const wallet = (await db.query('SELECT balance_usd_cents,locked_usd_cents FROM billing_wallets WHERE user_id=$1', [userId])).rows[0];
  if (!wallet) return null;
  const ledger = (await db.query(`SELECT
    COALESCE(sum(t.amount_usd_cents) FILTER (WHERE t.status='completed' AND (t.type='ads_earning' OR (t.type='wallet_fund' AND EXISTS(
      SELECT 1 FROM billing_provider_events e WHERE e.provider='paystack' AND e.reference='charge.success:'||t.reference AND e.processed
      AND e.raw_payload->'data'->>'domain'=$3)))),0)::text AS proven,
    COALESCE(sum(t.amount_usd_cents) FILTER (WHERE t.status='completed' AND (t.type IN ('wallet_withdraw','ads_spend','internal_debit')
      OR (t.type IN ('subscription_charge','subscription_renewal','one_time_payment') AND t.provider='internal'))),0)::text AS spent,
    COALESCE(sum(t.amount_usd_cents) FILTER (WHERE t.status='pending' AND t.type='wallet_withdraw' AND t.reference<>$2),0)::text AS other_pending,
    COALESCE(sum(t.amount_usd_cents) FILTER (WHERE t.status='pending' AND t.type='wallet_withdraw' AND t.reference=$2),0)::text AS this_pending,
    max(t.metadata) FILTER (WHERE t.type='wallet_withdraw' AND t.reference=$2) AS metadata
    FROM billing_transactions t WHERE t.user_id=$1`, [userId, reference, environment])).rows[0];
  let metadata: any; try { metadata = JSON.parse(ledger.metadata || '{}'); } catch { metadata = {}; }
  return { balanceUsdCents: wallet.balance_usd_cents, lockedUsdCents: wallet.locked_usd_cents, thisPendingUsdCents: Number(ledger.this_pending),
    clearedUsdCents: Math.max(0, Number(ledger.proven) - Number(ledger.spent) - Number(ledger.other_pending)), metadata };
}
/** A waiting request keeps its money set aside until an admin decides. */
export const WAITING_WITHDRAWALS = `SELECT t.reference FROM billing_transactions t JOIN billing_withdrawal_requests w ON w.transaction_id=t.id
  WHERE t.type='wallet_withdraw' AND t.provider='paystack' AND t.status='pending' AND t.reference LIKE 'wd\\_%'`;
