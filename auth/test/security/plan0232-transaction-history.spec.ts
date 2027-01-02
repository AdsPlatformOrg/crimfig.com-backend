import { checkExportDates, pageNumber, transactionDirection, transactionFilters, transactionLabel, transactionsCsv } from '../../../api/billing-api/src/modules/transactions/transaction-history';

describe('PLAN-0232 transaction history rules', () => {
  test.each([
    [{ type: 'money' }], [{ type: 'wallet_fund,' }], [{ type: ['wallet_fund'] }], [{ status: 'done' }], [{ status: ['completed'] }],
    [{ from: '2026-02-30' }], [{ from: '31/12/2026' }], [{ to: ['2026-12-31'] }], [{ from: "2026-12-31' OR 1=1" }], [{ from: '2026-12-31', to: '2026-12-30' }],
  ])('refuses the filter %j', query => { expect(() => transactionFilters(query)).toThrow(); });

  test('includes the whole last day, over a month and a year end', () => {
    expect(transactionFilters({})).toEqual({ types: [] });
    expect(transactionFilters({ type: 'internal_debit,internal_credit', status: 'completed', from: '2026-12-01', to: '2026-12-31' }))
      .toEqual({ types: ['internal_debit', 'internal_credit'], status: 'completed', from: '2026-12-01', until: '2027-01-01' });
  });

  test('page numbers have limits', () => {
    expect([pageNumber(undefined, 20, 1, 100), pageNumber('5', 20, 1, 100), pageNumber('500', 20, 1, 100)]).toEqual([20, 5, 100]);
    for (const value of ['0', '-1', '1.5', 'x', ['5']]) expect(() => pageNumber(value, 20, 1, 100)).toThrow();
  });

  test('a file covers at most 12 months and ends today in Lagos', () => {
    const check = (from?: string, until?: string, now = '2027-01-02T12:00:00Z') => () => checkExportDates({ types: [], from, until }, new Date(now));
    expect(check('2026-01-01', '2027-01-01')).not.toThrow();
    expect(check('2026-01-01', '2027-01-02')).toThrow();
    expect(check('2026-01-03')).not.toThrow();
    expect(check('2026-01-02')).toThrow();
    expect(check('2026-01-03', undefined, '2027-01-02T23:30:00Z')).toThrow(); // Already 3 January in Lagos.
    expect(check()).toThrow();
  });

  test.each([
    ['wallet_fund', 'completed', {}, 'Money added', 'in'], ['wallet_fund', 'pending', {}, 'Money added', 'none'], ['wallet_fund', 'failed', {}, 'Money added', 'none'],
    ['wallet_withdraw', 'pending', {}, 'Withdrawal', 'out'], ['wallet_withdraw', 'completed', {}, 'Withdrawal', 'out'], ['wallet_withdraw', 'reversed', {}, 'Withdrawal', 'none'],
    ['ads_earning', 'pending', {}, 'Ad earnings', 'none'], ['ads_earning', 'completed', {}, 'Ad earnings', 'in'], ['ads_spend', 'completed', {}, 'Ad spend', 'out'],
    ['internal_debit', 'completed', { kind: 'campaign_escrow' }, 'Campaign budget set aside', 'none'],
    ['internal_credit', 'completed', { kind: 'campaign_escrow' }, 'Campaign budget returned', 'none'],
    ['internal_debit', 'completed', { kind: 'funded_ad_recovery' }, 'Earnings taken back', 'out'],
    ['internal_credit', 'completed', { kind: 'funded_ad_rebate' }, 'Ad spend refunded', 'in'],
    ['internal_credit', 'completed', { kind: 'constructor' }, 'Credit', 'in'], ['reversal', 'pending', {}, 'Card return', 'out'],
  ] as const)('%s, %s, %j reads as "%s" and goes %s', (type, status, metadata, label, direction) => {
    expect(transactionLabel(type, metadata)).toBe(label);
    expect(transactionDirection({ type, status, provider: 'internal' }, metadata)).toBe(direction);
  });

  test('a subscription paid by card does not touch the wallet', () => {
    expect(transactionDirection({ type: 'subscription_charge', status: 'completed', provider: 'paystack' }, {})).toBe('none');
    expect(transactionDirection({ type: 'subscription_charge', status: 'completed', provider: 'internal' }, {})).toBe('out');
  });

  test('CSV keeps exact amounts and Lagos time, and never runs text as a formula', () => {
    const base = { type: 'wallet_fund' as const, status: 'completed' as const, provider: 'paystack', amountUsdCents: 30001, amountNgnKobo: 46501550, exchangeRateNumeric: '1550.000000' };
    const csv = transactionsCsv([
      { ...base, reference: 'ref-1', metadata: JSON.stringify({ description: '=HYPERLINK("https://x.test"), "hi"' }), createdAt: new Date('2026-12-31T23:30:00Z') },
      { ...base, amountNgnKobo: null, exchangeRateNumeric: null, reference: null, metadata: 'not json', createdAt: new Date('2026-12-31T22:59:59Z') },
    ]);
    expect(csv.startsWith('\uFEFFDate (Lagos time),Type')).toBe(true);
    expect(csv.split('\r\n').slice(1)).toEqual([
      '2027-01-01 00:30:00,"Money added","\'=HYPERLINK(""https://x.test""), ""hi""",completed,In,300.01,465015.50,1550,"ref-1"',
      '2026-12-31 23:59:59,"Money added","",completed,In,300.01,,,""', '',
    ]);
  });
});
