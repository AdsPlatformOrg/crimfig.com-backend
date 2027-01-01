import { buyMicros, crimfigRate, inUse, koboFor, manualConcern, withdrawalRate, providerRate, rateMicros, rateProblem, rateText, sellMicros } from '../../../api/billing-api/src/modules/exchange-rate/crimfig-rate';
import { lateCredit, paidAt } from '../../../api/billing-api/src/modules/wallet/funding-rules';
import { cardReturnAmount, DEPOSIT_WAIT_MS, LedgerRow, priceWithdrawal, WalletSources } from '../../../api/billing-api/src/modules/withdrawals/wallet-sources';
import { fixedRate, providerRow } from './crimfig-rate.fixture';

const NOW = Date.UTC(2026, 11, 31, 12), DAY = 86_400_000;
describe('PLAN-0200 rate', () => {
  const mid = rateMicros(1480.25), at = (value: number, updatedAt = NOW - 1000) => ({ mid: rateMicros(value), updatedAt });
  test('1.5% each way, exact to a millionth, and kobo to the nearest one', () => {
    expect(rateText(buyMicros(mid))).toBe('1502.453750'); expect(rateText(sellMicros(mid))).toBe('1458.046250');
    expect(koboFor(1000, buyMicros(mid))).toBe(1_502_454); expect(koboFor(0, mid)).toBe(0);
    for (const bad of [0, -1, NaN, Infinity, '1e3', '1.0000001', '']) expect(() => rateMicros(bad as any)).toThrow();
  });
  test.each([['official_rate_missing', at(1480), null, 1480], ['rate_too_old', at(1480, NOW - DAY), 1400, 1480], ['rate_too_old', at(1480, NOW + 120_000), 1400, 1480], ['below_official_rate', at(1399.99), 1400, 1400],
    ['too_far_above_official_rate', at(1610.01), 1400, 1600], ['sudden_change', at(1554.01), 1400, 1480], ['sudden_change', at(1405), 1400, 1480], [null, at(1554), 1400, 1480], [null, at(1610), 1400, null], [null, at(1400), 1400, 1400]] as const)('%s', (problem, quote, official, last) => {
    expect(rateProblem(quote, official && rateMicros(official), last && rateMicros(last), NOW)).toBe(problem);
  });
  test('a rate whose buy side is not above its sell side is refused', () => { expect(rateProblem({ mid: 1n, updatedAt: NOW }, 1n, 1n, NOW)).toBe('buy_not_above_sell'); });
  test('only the exact answer we asked for is read', () => {
    const good = { status: 'success', data: { timestamp: NOW, base: 'USD', market: 'parallel', rates: 1480.25 } }; expect(providerRate(good)).toEqual({ mid, updatedAt: NOW });
    for (const change of [{ base: 'EUR' }, { market: 'official' }, { rates: '1480' }, { rates: 0 }, { rates: undefined }, { timestamp: undefined }, { timestamp: 0 }]) expect(providerRate({ ...good, data: { ...good.data, ...change } })).toBeNull();
    for (const raw of [null, {}, { ...good, status: 'error' }]) expect(providerRate(raw)).toBeNull();
  });
  test('a saved row is used only while every figure follows from the answer', () => {
    const row = { id: 'r', source: 'monierate', refusedReason: null, fetchedAt: new Date(NOW), ...providerRow(1480.25, NOW - 1000) }; expect(crimfigRate(row)).toMatchObject({ buy: 1502.45375, sell: 1458.04625 });
    for (const change of [{ sellRate: '1470.000000' }, { buyRate: '1480.000000' }, { usdToNgn: '1481.000000' }, { source: 'exchangerate_api' }, { refusedReason: 'sudden_change' }, { providerUpdatedAt: new Date(NOW) }]) expect(crimfigRate({ ...row, ...change })).toBeNull();
    expect(crimfigRate({ ...row, refusedReason: 'sudden_change' }, true)).not.toBeNull(); expect(crimfigRate({ ...row, refusedReason: 'below_official_rate' }, true)).toBeNull();
  });
  test('a rate set by hand is read only with its two administrators and exact figures', () => {
    const row = { id: 'm', source: 'manual', refusedReason: null, fetchedAt: new Date(NOW), ...providerRow(1480.25, NOW), rawMainResponse: { setBy: 'a', approvedBy: 'b', proposalId: 'p', rate: '1480.250000', setAt: NOW, previous: null } }; expect(crimfigRate(row)).toMatchObject({ buy: 1502.45375, manual: true });
    for (const change of [{ sellRate: '1470.000000' }, { rawMainResponse: providerRow(1480.25, NOW).rawMainResponse }, { rawMainResponse: { ...row.rawMainResponse, setBy: undefined } }, { rawMainResponse: { ...row.rawMainResponse, approvedBy: 'a' } }, { rawMainResponse: { ...row.rawMainResponse, rate: '1481' } }, { source: 'monierate' }]) expect(crimfigRate({ ...row, ...change })).toBeNull();
  });
  test('a good rate is in use for 5 days, also for withdrawals while a lower one waits', () => {
    const good = { ...fixedRate(1500, 1450), providerUpdatedAt: new Date(NOW) }, low = { ...fixedRate(1400, 1350), providerUpdatedAt: new Date(NOW) };
    expect(inUse(good, NOW + 5 * DAY - 1)).toBe(good); expect(inUse(good, NOW + 5 * DAY)).toBeNull(); expect(withdrawalRate(good, low, NOW)).toBe(low); expect(withdrawalRate(good, low, NOW + 5 * DAY)).toBeNull(); expect(withdrawalRate(null, low, NOW)).toBeNull();
  });
  test.each([[1500, 1450, 1400, null], [1523, 1450, 1400, 'large_change'], [1390, 1400, 1400, 'large_change'], [1611, 1600, 1400, 'large_change'], [1500, null, 1400, 'large_change'], [1500, 1450, null, 'large_change'], [2176, 1450, 1400, 'refused'], [966, 1450, 1400, 'refused'], [1500, null, null, 'refused'], [2175, 1450, 1400, 'large_change']] as const)('typed %s after %s with official %s: %s', (value, last, official, concern) => {
    expect(manualConcern(rateMicros(value), last && rateMicros(last), official && rateMicros(official))).toBe(concern);
  });
});
describe('PLAN-0200 late payments', () => {
  test('a late payment never gains from the old rate, and never gets more than it was quoted', () => {
    expect(lateCredit(1_500_000, 1000, fixedRate(1600))).toMatchObject({ amountUsdCents: 937 }); expect(lateCredit(1_500_000, 1000, fixedRate(1400))).toBeNull(); expect(lateCredit(1_500_000, 1000, null)).toBeNull();
    expect(paidAt({ paid_at: new Date(NOW - 5000).toISOString() }, NOW)).toBe(NOW - 5000); expect(paidAt({ paid_at: new Date(NOW + 5000).toISOString() }, NOW)).toBe(NOW); expect(paidAt({}, NOW)).toBe(NOW);
  });
});
describe('PLAN-0200 where wallet money came from', () => {
  let next = 0;
  const row = (type: string, cents: number, change: Partial<LedgerRow> & { days?: number } = {}): LedgerRow => { const { days = 30, ...rest } = change, time = NOW - days * DAY; next++;
    return { id: `row-${next}`, type, status: 'completed', provider: type === 'wallet_fund' ? 'paystack' : 'internal', reference: `ref-${next}`, cents, kobo: null, rate: null, metadata: {}, order: next, returnOrder: null, createdAt: time, updatedAt: time, proof: null, ...rest }; };
  const deposit = (cents: number, rate: number, { days = 30, country = 'NG' as string | null, channel = 'card', fee = 0, terms = true } = {}) => row('wallet_fund', cents, { days, kobo: Math.round(cents * rate), rate: String(rate), metadata: terms ? { cardReturnTerms: 'v' } : {},
    proof: { paidAt: NOW - days * DAY, channel, country, feeKobo: fee } });
  const left = (sources: WalletSources) => ({ deposits: sources.deposits.map(d => d.left), earnings: sources.earnings, other: sources.other });
  test('spending takes the oldest deposit first and then earnings; withdrawing takes earnings first', () => {
    const rows = [deposit(1000, 1400), row('ads_earning', 500), deposit(1000, 1500), row('ads_spend', 1200)]; const sources = new WalletSources(rows);
    expect(left(sources)).toEqual({ deposits: [0, 800], earnings: 500, other: 0 }); expect(sources.split(900, NOW)).toEqual([{ depositId: null, amountUsdCents: 500 }, { depositId: rows[2].id, amountUsdCents: 400 }]);
    expect(sources.split(1301, NOW)).toBeNull(); expect(left(new WalletSources([...rows, row('ads_spend', 1100)]))).toEqual({ deposits: [0, 0], earnings: 200, other: 0 });
  });
  test('the wait is exactly 7 days, and unknown or foreign cards cannot be withdrawn', () => {
    const d = deposit(1000, 1400, { days: 0 }), sources = new WalletSources([d]); expect(sources.withdrawable(NOW + DEPOSIT_WAIT_MS - 1)).toBe(0); expect(sources.withdrawable(NOW + DEPOSIT_WAIT_MS)).toBe(1000);
    for (const country of ['US', null]) { const s = new WalletSources([deposit(1000, 1400, { country })]); expect(s.withdrawable(NOW)).toBe(0); expect(s.cardDeposits()).toHaveLength(1); }
    expect(new WalletSources([deposit(1000, 1400, { country: null, channel: 'bank_transfer' })]).withdrawable(NOW)).toBe(1000); expect(new WalletSources([{ ...deposit(1000, 1400), proof: null }]).withdrawable(NOW)).toBe(0);
  });
  test('an unspent deposit is paid at the lower of its own rate and today', () => {
    const sources = new WalletSources([deposit(10_000, 1396.69), row('ads_earning', 1000)]);
    expect(priceWithdrawal(sources, 6000, NOW, rateMicros(1443))).toMatchObject({ grossKobo: 1000 * 1443 + 5000 * 1396.69 }); expect(priceWithdrawal(sources, 6000, NOW, rateMicros(1300))).toMatchObject({ grossKobo: 6000 * 1300 });
  });
  test('rewards and refunds can be spent but not withdrawn', () => { const s = new WalletSources([row('internal_credit', 700), row('refund', 300)]); expect(s.withdrawable(NOW)).toBe(0); expect(s.other).toBe(1000); });
  test('campaign money that comes back returns to the same deposit', () => {
    const e = { escrowId: 'e1', kind: 'campaign_escrow' }, rows = [deposit(1000, 1400), row('internal_debit', 800, { metadata: e }), row('ads_spend', 300, { metadata: { escrowId: 'e1' } })];
    expect(left(new WalletSources(rows))).toEqual({ deposits: [200], earnings: 0, other: 0 }); expect(left(new WalletSources([...rows, row('internal_credit', 500, { metadata: e })]))).toEqual({ deposits: [700], earnings: 0, other: 0 });
  });
  test('a returned withdrawal gives back what it took, at the point it came back', () => {
    const rows = [deposit(1000, 1400), row('ads_earning', 500), row('wallet_withdraw', 700, { status: 'failed' })]; rows[2].returnOrder = ++next; expect(left(new WalletSources(rows))).toEqual({ deposits: [1000], earnings: 500, other: 0 });
    expect(left(new WalletSources(rows, rows[2].id))).toEqual({ deposits: [1000], earnings: 500, other: 0 });
  });
  test('an invented split in a saved request is not trusted', () => {
    const d = deposit(1000, 1400), bad = row('wallet_withdraw', 500, { status: 'pending', metadata: { payoutQuote: { split: [{ depositId: null, amountUsdCents: 500 }] } } }); expect(left(new WalletSources([d, bad]))).toEqual({ deposits: [500], earnings: 0, other: 0 });
  });
  test('a card return is the unspent share of the naira paid, less the fee once', () => {
    const [d] = new WalletSources([deposit(10_000, 1400, { country: 'US', fee: 50_000 }), row('ads_spend', 4000)]).deposits;
    expect(cardReturnAmount(d, 0)).toEqual({ amountUsdCents: 6000, returnKobo: 6000 * 1400 - 50_000, feeKobo: 50_000 }); expect(cardReturnAmount(d, 50_000)).toMatchObject({ returnKobo: 6000 * 1400, feeKobo: 0 });
    expect(cardReturnAmount({ ...d, feeKobo: 8_400_000 }, 0)).toBeNull(); expect(cardReturnAmount({ ...d, feeKobo: null }, 0)).toBeNull(); expect(cardReturnAmount({ ...d, local: true }, 0)).toBeNull();
  });
});
