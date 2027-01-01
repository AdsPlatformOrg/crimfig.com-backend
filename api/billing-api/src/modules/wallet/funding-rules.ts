import { CrimfigRate, RATE_LIFETIME_MS } from '../exchange-rate/crimfig-rate';

/** PLAN-0200 rules 2 and 6. */
export const CHECKOUT_LIFETIME_MS = 30 * 60_000;
export const MAX_DEPOSIT_USD_CENTS = 100_000;
/** For each person in any 24 hours. Unpaid checkouts count, because they can still be paid. */
export const MAX_DAILY_DEPOSITS_USD_CENTS = 200_000;
export const DEPOSIT_DAY_MS = RATE_LIFETIME_MS;
/** The words shown before payment about returns to international cards. Change this when those words change. */
export const CARD_RETURN_TERMS = '2026-12-31';

/** When the payer paid, by Paystack's clock. Without a usable time, it counts as paid now. */
export function paidAt(data: any, now: number) {
  const time = Date.parse(data?.paid_at ?? data?.paidAt ?? '');
  return Number.isFinite(time) && time <= now ? time : now;
}
/** A late payment is always credited, at the rate that gives fewer dollars. Null means the quoted amount stands. */
export function lateCredit(paidKobo: number, quotedCents: number, rate: CrimfigRate | null): { amountUsdCents: number; rate: CrimfigRate } | null {
  if (!rate) return null;
  const amountUsdCents = Number(BigInt(paidKobo) * 1_000_000n / rate.buyMicros);
  return amountUsdCents > 0 && amountUsdCents < quotedCents ? { amountUsdCents, rate } : null;
}
