import { buyMicros, CrimfigRate, rateMicros, rateText, sellMicros } from '../../../api/billing-api/src/modules/exchange-rate/crimfig-rate';

/** A CrimFig rate with these two sides, for tests that do not exercise the rate itself. */
export function fixedRate(buy: number, sell = buy, rateId = 'persisted-quote'): CrimfigRate {
  return { rateId, buy, sell, buyMicros: rateMicros(buy), sellMicros: rateMicros(sell), fetchedAt: new Date(), providerUpdatedAt: new Date() };
}
/** Stands in for CrimfigRateService. Null means there has never been a rate; `last` is the rate that payments use. */
export function fixedRates(rate: CrimfigRate | null, last: CrimfigRate | null = rate) {
  return { forVisitor: async () => rate, currentOrNull: async () => rate, current: async () => { if (!rate) throw new Error('paused'); return rate; }, forPayer: async () => last, payment: async () => last, lastGood: async () => last, visit: async () => undefined } as any;
}
/** The answer the provider would give, and the columns saved from it. */
export function providerRow(mid: number | string, updatedAt = Date.now() - 60_000) {
  const micros = rateMicros(mid);
  return { usdToNgn: rateText(micros), buyRate: rateText(buyMicros(micros)), sellRate: rateText(sellMicros(micros)), providerUpdatedAt: new Date(updatedAt),
    rawMainResponse: { status: 'success', data: { timestamp: updatedAt, base: 'USD', market: 'parallel', rates: Number(rateText(micros)) } } };
}
