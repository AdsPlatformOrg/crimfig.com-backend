import { LedgerRow, WalletSources } from '../modules/withdrawals/wallet-sources';

/** Read-only money facts, shared by Billing, the gateway and the evidence worker so all use one definition of available money. */
export interface OwnerMoney {
  balanceUsdCents: number; lockedUsdCents: number; clearedUsdCents: number; thisPendingUsdCents: number; metadata: any;
  /** A disputed payment stops this account's withdrawals until staff allow them. */
  held: boolean;
  /** The wallet now or, for a request already set aside, just before it. */
  sources: WalletSources;
}
export interface Reader { query(text: string, values?: unknown[]): Promise<{ rows: any[] }> }

const parsed = (value: unknown) => { try { return JSON.parse(String(value || '{}')) ?? {}; } catch { return {}; } };
const whole = (value: unknown) => value === null || value === undefined ? null : Number(value);
/** Deposits count only with a signed Paystack notice for this environment. */
export async function ledgerRows(db: Reader, userId: string, environment: string): Promise<LedgerRow[]> {
  const { rows } = await db.query(`SELECT t.id,t.type::text AS type,t.status::text AS status,t.provider,t.reference,t.amount_usd_cents,t.amount_ngn_kobo,
    t.exchange_rate_numeric::text AS rate,t.metadata,t.ledger_order::text AS ledger_order,t.ledger_return_order::text AS ledger_return_order,
    (extract(epoch FROM t.created_at)*1000)::float8 AS created_ms,(extract(epoch FROM t.updated_at)*1000)::float8 AS updated_ms,
    e.id IS NOT NULL AS proven,e.raw_payload->'data'->>'paid_at' AS paid_at,e.raw_payload->'data'->>'channel' AS channel,
    e.raw_payload->'data'->'authorization'->>'country_code' AS country,e.raw_payload->'data'->>'fees' AS fees
    FROM billing_transactions t LEFT JOIN billing_provider_events e ON t.type='wallet_fund' AND e.provider='paystack'
      AND e.reference='charge.success:'||t.reference AND e.processed AND e.raw_payload->'data'->>'domain'=$2
    WHERE t.user_id=$1 AND (t.status<>'pending' OR t.type IN ('wallet_withdraw','reversal'))`, [userId, environment]);
  return rows.map(r => {
    const paid = Date.parse(r.paid_at ?? ''), fee = Number(r.fees ?? NaN);
    return { id: r.id, type: r.type, status: r.status, provider: r.provider, reference: r.reference, cents: r.amount_usd_cents, kobo: r.amount_ngn_kobo, rate: r.rate, metadata: parsed(r.metadata),
      order: whole(r.ledger_order), returnOrder: whole(r.ledger_return_order), createdAt: Number(r.created_ms), updatedAt: Number(r.updated_ms),
      proof: r.proven ? { paidAt: Number.isFinite(paid) && paid <= Number(r.updated_ms) ? paid : Number(r.updated_ms), channel: r.channel, country: r.country, feeKobo: Number.isSafeInteger(fee) && fee >= 0 ? fee : null } : null };
  });
}

/** With `reference`, looks at the wallet as it was just before that request set its money aside. */
export async function ownerMoney(db: Reader, userId: string, environment: string, reference = '', now = Date.now()): Promise<OwnerMoney | null> {
  const wallet = (await db.query('SELECT balance_usd_cents,locked_usd_cents FROM billing_wallets WHERE user_id=$1', [userId])).rows[0];
  if (!wallet) return null;
  const held = (await db.query('SELECT EXISTS(SELECT 1 FROM billing_withdrawal_holds WHERE user_id=$1 AND lifted_at IS NULL) AS held', [userId])).rows[0].held === true;
  const rows = await ledgerRows(db, userId, environment);
  const mine = reference ? rows.find(r => r.type === 'wallet_withdraw' && r.reference === reference) : undefined;
  const pending = mine?.status === 'pending' ? mine : undefined, sources = new WalletSources(rows, pending?.id), at = pending ? pricedAt(pending.metadata, now) : now;
  return { balanceUsdCents: wallet.balance_usd_cents, lockedUsdCents: wallet.locked_usd_cents, thisPendingUsdCents: pending?.cents ?? 0,
    clearedUsdCents: at === null ? 0 : sources.withdrawable(at), metadata: mine?.metadata ?? {}, held, sources };
}
/** The moment the wait was checked. A time in the future would skip the wait, so it is refused. */
export function pricedAt(metadata: any, now: number): number | null {
  const at = Date.parse(metadata?.payoutQuote?.pricedAt ?? '');
  return Number.isFinite(at) && at <= now ? at : null;
}
/** A waiting request keeps its money set aside until an admin decides. */
export const WAITING_WITHDRAWALS = `SELECT t.reference FROM billing_transactions t JOIN billing_withdrawal_requests w ON w.transaction_id=t.id
  WHERE t.type='wallet_withdraw' AND t.provider='paystack' AND t.status='pending' AND t.reference LIKE 'wd\\_%'`;
