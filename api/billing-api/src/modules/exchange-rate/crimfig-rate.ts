/** PLAN-0200. One definition of the CrimFig rate, used by Billing and by the separate payout gateway. No I/O. */

/** 1.5% each way. Payments to us use buy; withdrawals and the naira shown for a wallet use sell. */
export const RATE_SPREAD_BPS = 150;
/** Every request costs money, so the timer asks about 4 times a day (JED, 2026-12-31). */
export const RATE_CHECK_MS = 6 * 60 * 60_000;
/** After a request that got no usable answer. A refused rate is an answer and waits for the next normal check. */
export const RATE_RETRY_MS = 2 * 60 * 60_000;
/** An administrator can check by hand, but not more often than this. */
export const RATE_MANUAL_MS = 60_000;
/** Judged by the provider's own time, so an old answer is never saved as a new rate. */
export const RATE_LIFETIME_MS = 24 * 60 * 60_000;
/** After this long without a new rate, new payments and withdrawals wait until a good rate arrives or a Platform Admin sets one (JED, 2027-01-01). */
export const RATE_MAX_AGE_MS = 5 * 24 * 60 * 60_000;
export const RATE_MAX_ABOVE_OFFICIAL_BPS = 1_500;
export const RATE_MAX_CHANGE_BPS = 500;
/** A rate set by hand can be at most this many times above or below the last one. This catches a wrong digit. */
export const RATE_MANUAL_MAX_TIMES = 1.5;

const MICRO = 1_000_000n;
/** Rates are held as whole millionths of a naira, as the database does. */
export const rateMicros = (rate: number | string) => {
  const text = typeof rate === 'number' ? (Number.isFinite(rate) && rate < 1e12 ? rate.toFixed(6) : '') : rate;
  const match = /^(\d{1,12})(?:\.(\d{1,6}))?$/.exec(text);
  if (!match) throw new Error('Invalid exchange rate');
  const value = BigInt(match[1]) * MICRO + BigInt((match[2] ?? '').padEnd(6, '0'));
  if (value <= 0n) throw new Error('Invalid exchange rate');
  return value;
};
export const rateText = (micros: bigint) => `${micros / MICRO}.${String(micros % MICRO).padStart(6, '0')}`;
const spread = (mid: bigint, bps: number) => (mid * BigInt(10_000 + bps) + 5_000n) / 10_000n;
export const buyMicros = (mid: bigint) => spread(mid, RATE_SPREAD_BPS);
export const sellMicros = (mid: bigint) => spread(mid, -RATE_SPREAD_BPS);
/** Kobo for whole cents, to the nearest kobo. Naira per dollar equals kobo per cent. */
export const koboFor = (cents: number, micros: bigint) => Number((BigInt(cents) * micros + MICRO / 2n) / MICRO);

export type RateProblem = 'official_rate_missing' | 'rate_too_old' | 'buy_not_above_sell' | 'below_official_rate' | 'too_far_above_official_rate' | 'sudden_change';
export function providerRate(raw: any): { mid: bigint; updatedAt: number } | null {
  const data = raw?.data;
  if (raw?.status !== 'success' || data?.base !== 'USD' || data.market !== 'parallel' || typeof data.rates !== 'number'
    || !Number.isSafeInteger(data.timestamp) || data.timestamp <= 0) return null;
  try { return { mid: rateMicros(data.rates), updatedAt: data.timestamp }; } catch { return null; }
}
/** A rate entered by hand waits this long for a second Platform Admin. */
export const RATE_PROPOSAL_MS = 24 * 60 * 60_000;
/** What is saved when one Platform Admin enters a rate and another approves it (JED, 2027-01-01). `setAt` is the approval. */
export interface ManualRate { setBy: string; approvedBy: string; proposalId: string; rate: string; setAt: number; previous: { rateId: string; rate: string } | null }
export function manualRate(raw: any): { mid: bigint; updatedAt: number } | null {
  if (typeof raw?.setBy !== 'string' || typeof raw.approvedBy !== 'string' || raw.setBy === raw.approvedBy || typeof raw.rate !== 'string' || !Number.isSafeInteger(raw.setAt) || raw.setAt <= 0) return null;
  try { return { mid: rateMicros(raw.rate), updatedAt: raw.setAt }; } catch { return null; }
}
/** Why a rate typed by hand needs a second look. `refused` means it cannot be used at all. */
export function manualConcern(mid: bigint, last: bigint | null, official: bigint | null): 'refused' | 'large_change' | null {
  const base = last ?? official, times = BigInt(RATE_MANUAL_MAX_TIMES * 10);
  if (!base || mid * 10n > base * times || mid * times < base * 10n) return 'refused';
  const change = last === null ? 0n : mid > last ? mid - last : last - mid;
  return last === null || change * 10_000n > last * BigInt(RATE_MAX_CHANGE_BPS) || !official || mid < official || mid * 10_000n > official * BigInt(10_000 + RATE_MAX_ABOVE_OFFICIAL_BPS) ? 'large_change' : null;
}
const current = (updatedAt: number, now: number) => updatedAt <= now + 60_000 && now - updatedAt < RATE_LIFETIME_MS;
/** Why this rate must not be used, or null when it is safe. `lastAccepted` is null only before the first rate. */
export function rateProblem(quote: { mid: bigint; updatedAt: number }, official: bigint | null, lastAccepted: bigint | null, now: number): RateProblem | null {
  if (!official) return 'official_rate_missing';
  if (!current(quote.updatedAt, now)) return 'rate_too_old';
  if (buyMicros(quote.mid) <= sellMicros(quote.mid)) return 'buy_not_above_sell';
  if (quote.mid < official) return 'below_official_rate';
  if (quote.mid * 10_000n > official * BigInt(10_000 + RATE_MAX_ABOVE_OFFICIAL_BPS)) return 'too_far_above_official_rate';
  const change = lastAccepted === null ? 0n : quote.mid > lastAccepted ? quote.mid - lastAccepted : lastAccepted - quote.mid;
  if (lastAccepted !== null && change * 10_000n > lastAccepted * BigInt(RATE_MAX_CHANGE_BPS)) return 'sudden_change';
  return null;
}

export interface CrimfigRate { rateId: string; buy: number; sell: number; buyMicros: bigint; sellMicros: bigint; fetchedAt: Date; providerUpdatedAt: Date; manual?: boolean }
/** Accepts a saved row only when every figure still follows from the provider's own answer, or from what the administrator typed. It does not look at the age; `inUse` does.
 * `sudden` also allows a rate that waits only because it moved more than 5%. */
export function crimfigRate(row: any, sudden = false): CrimfigRate | null {
  const refused = row?.refusedReason ?? null;
  if (!row?.id || !['monierate', 'manual'].includes(row.source) || (refused !== null && !(sudden && refused === 'sudden_change'))) return null;
  const manual = row.source === 'manual', proof = (manual ? manualRate : providerRate)(row.rawMainResponse), saved = new Date(row.providerUpdatedAt).getTime(), fetched = new Date(row.fetchedAt).getTime();
  if (!proof || saved !== proof.updatedAt || !Number.isFinite(fetched)) return null;
  try {
    const buy = buyMicros(proof.mid), sell = sellMicros(proof.mid);
    if (rateMicros(String(row.usdToNgn)) !== proof.mid || rateMicros(String(row.buyRate)) !== buy || rateMicros(String(row.sellRate)) !== sell || buy <= sell) return null;
    return { rateId: row.id, buy: Number(rateText(buy)), sell: Number(rateText(sell)), buyMicros: buy, sellMicros: sell, fetchedAt: new Date(fetched), providerUpdatedAt: new Date(saved), manual };
  } catch { return null; }
}
/** The rate while it may still price new payments and withdrawals, or null. */
export const inUse = (rate: CrimfigRate | null, now = Date.now()) => rate && now - rate.providerUpdatedAt.getTime() < RATE_MAX_AGE_MS ? rate : null;
/** While a sudden change waits for an administrator, they use the lower rate, so CrimFig never overpays. */
export const withdrawalRate = (accepted: CrimfigRate | null, waiting: CrimfigRate | null, now = Date.now()) => inUse(accepted, now) && waiting && waiting.sellMicros < accepted!.sellMicros ? waiting : inUse(accepted, now);
/** The same row as read by a plain SQL query. */
export const crimfigRateFromSql = (row: any, sudden = false) => crimfigRate(row && { id: row.id, source: row.source, usdToNgn: row.usd_to_ngn, buyRate: row.buy_rate,
  sellRate: row.sell_rate, refusedReason: row.refused_reason, providerUpdatedAt: row.provider_updated_at, rawMainResponse: row.raw_main_response, fetchedAt: row.fetched_at }, sudden);
