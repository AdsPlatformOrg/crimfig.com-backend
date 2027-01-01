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
/** A saved good rate older than this is too old (JED, 2027-01-01). */
export const RATE_MAX_AGE_MS = 5 * 24 * 60 * 60_000;
export const RATE_MAX_ABOVE_OFFICIAL_BPS = 1_500;
export const RATE_MAX_CHANGE_BPS = 500;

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

export interface CrimfigRate { rateId: string; buy: number; sell: number; buyMicros: bigint; sellMicros: bigint; fetchedAt: Date; providerUpdatedAt: Date }
/** Accepts a saved row only when every figure still follows from the provider's own answer. A good rate stays usable however old it is.
 * `sudden` also allows a rate that waits only because it moved more than 5%. */
export function crimfigRate(row: any, sudden = false): CrimfigRate | null {
  const refused = row?.refusedReason ?? null;
  if (!row?.id || row.source !== 'monierate' || (refused !== null && !(sudden && refused === 'sudden_change'))) return null;
  const proof = providerRate(row.rawMainResponse), saved = new Date(row.providerUpdatedAt).getTime(), fetched = new Date(row.fetchedAt).getTime();
  if (!proof || saved !== proof.updatedAt || !Number.isFinite(fetched)) return null;
  try {
    const buy = buyMicros(proof.mid), sell = sellMicros(proof.mid);
    if (rateMicros(String(row.usdToNgn)) !== proof.mid || rateMicros(String(row.buyRate)) !== buy || rateMicros(String(row.sellRate)) !== sell || buy <= sell) return null;
    return { rateId: row.id, buy: Number(rateText(buy)), sell: Number(rateText(sell)), buyMicros: buy, sellMicros: sell, fetchedAt: new Date(fetched), providerUpdatedAt: new Date(saved) };
  } catch { return null; }
}
/** Withdrawals never wait for a rate (JED, 2026-12-31). While a sudden change waits for an administrator, they use the lower rate, so CrimFig never overpays. */
export const withdrawalRate = (accepted: CrimfigRate | null, waiting: CrimfigRate | null) => accepted && waiting && waiting.sellMicros < accepted.sellMicros ? waiting : accepted;
/** The same row as read by a plain SQL query. */
export const crimfigRateFromSql = (row: any, sudden = false) => crimfigRate(row && { id: row.id, source: row.source, usdToNgn: row.usd_to_ngn, buyRate: row.buy_rate,
  sellRate: row.sell_rate, refusedReason: row.refused_reason, providerUpdatedAt: row.provider_updated_at, rawMainResponse: row.raw_main_response, fetchedAt: row.fetched_at }, sudden);
