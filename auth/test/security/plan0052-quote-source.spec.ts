jest.mock('@crimfig/shared', () => ({ ...jest.requireActual('../../../shared/src/financial-security/policy.config'), ...jest.requireActual('../../../shared/src/financial-security/authorization') }));
import { createHash } from 'crypto';
import { payoutRange } from '../../../shared/src/financial-security/policy.config';
import { withdrawalDigest } from '../../../shared/src/financial-security/authorization';
import { netWithdrawalQuote } from '../../../api/billing-api/src/modules/withdrawals/withdrawal-fees';
import { PostgresQuoteSource } from '../../../api/billing-api/src/financial-security/quote-source';
import { PRICING_RULES } from '../../../api/billing-api/src/modules/withdrawals/wallet-sources';
import { providerRow } from './crimfig-rate.fixture';
describe('PLAN-0052 independent read model', () => {
  const input = { userId: '11111111-1111-4111-8111-111111111111', requestId: '22222222-2222-4222-8222-222222222222', quoteId: '33333333-3333-4333-8333-333333333333', bankAccountId: '44444444-4444-4444-8444-444444444444', amountUsdCents: 5000 };
  const reference = 'wd_' + createHash('sha256').update(input.userId + ':' + input.requestId).digest('hex').slice(0, 40);
  const RATE = '77777777-7777-4777-8777-777777777777', DEPOSIT = 'deposit-1';
  /** The sell side is exactly 1010. */
  const rateRow = () => { const p = providerRow('1025.380711'); return { id: RATE, source: 'monierate', usd_to_ngn: p.usdToNgn, buy_rate: p.buyRate, sell_rate: p.sellRate, refused_reason: null, provider_updated_at: p.providerUpdatedAt, raw_main_response: p.rawMainResponse, fetched_at: new Date() }; };
  function setup() {
    const row: any = { status: 'ACTIVE', is_email_verified: true, active: true, is_verified: true, person_id: 'person', recovery_cleared_at: new Date(0),
      recipient_code: 'RCP_1', bank_code: '001', account_number: '0123456789', bank_version: new Date(1000),
      quote: { ...input, reference, requestId: input.requestId, recipientCode: 'RCP_1', ...netWithdrawalQuote(5_050_000), split: [{ depositId: DEPOSIT, amountUsdCents: 5000, rate: '1010.000000' }], pricing: PRICING_RULES, pricedAt: new Date(Date.now() - 1000).toISOString(), rateId: RATE, domain: 'test', expiresAt: new Date(Date.now() + 60000).toISOString() } };
    const wallet = { balance_usd_cents: 5000, locked_usd_cents: 0 }, old = Date.now() - 10 * 86_400_000, hold = { held: false }, now = { rate: null as any }, payout = { row: null as any };
    const deposit: any = { id: DEPOSIT, type: 'wallet_fund', status: 'completed', provider: 'paystack', reference: 'dep', amount_usd_cents: 5000, amount_ngn_kobo: 10_000_000, rate: '2000', metadata: '{}', ledger_order: '1', ledger_return_order: null,
      created_ms: old, updated_ms: old, proven: true, paid_at: new Date(old).toISOString(), channel: 'card', country: 'NG', fees: '0' };
    const ledger = [deposit], rate = rateRow();
    const db = { query: jest.fn(async (query: string) => ({ rows: query.startsWith('SELECT e.') ? [row] : query.startsWith('SELECT balance') ? [wallet] : query.startsWith('SELECT EXISTS') ? [hold] : query.startsWith('SELECT t.id') ? ledger
      : query.startsWith('SELECT t.metadata') ? (payout.row ? [payout.row] : []) : query.includes('billing_exchange_rates') ? [query.includes('WHERE id=') ? rate : now.rate ?? rate] : [] })), release: jest.fn() };
    const pool = { connect: jest.fn().mockResolvedValue(db), query: jest.fn().mockResolvedValue({ rows: [] }) };
    return { row, wallet, deposit, hold, now, rate, ledger, payout, db, pool, source: new PostgresQuoteSource(pool as any) };
  }
  test('invalid input cannot access the read source', async () => {
    const s = setup(); await expect(s.source.binding({ ...input, userId: 'forged' })).rejects.toThrow(); expect(s.pool.connect).not.toHaveBeenCalled();
  });
  test.each(['suspended', 'changed-recipient', 'wrong-amount', 'expired', 'recovery-hold', 'email-not-verified', 'stopped-identity', 'new-bank', 'low-balance', 'unproven-money', 'above-limit', 'waiting-deposit', 'international-card', 'dispute', 'no-rate', 'old-high-rate', 'high-rate-not-accepted', 'wrong-naira', 'old-rules', 'future-price'])('rejects %s source facts without a binding', async scenario => {
    const s = setup();
    if (scenario === 'suspended') s.row.status = 'SUSPENDED';
    if (scenario === 'changed-recipient') s.row.recipient_code = 'RCP_other';
    if (scenario === 'wrong-amount') s.row.quote.amountUsdCents++;
    if (scenario === 'expired') s.row.quote.expiresAt = new Date(0).toISOString();
    if (scenario === 'recovery-hold') s.row.recovery_cleared_at = new Date(Date.now() + 60000);
    if (scenario === 'email-not-verified') s.row.is_email_verified = false;
    if (scenario === 'stopped-identity') s.row.active = false;
    if (scenario === 'new-bank') s.row.bank_version = new Date();
    if (scenario === 'low-balance') s.wallet.balance_usd_cents = 4999;
    if (scenario === 'unproven-money') s.deposit.proven = false;
    if (scenario === 'waiting-deposit') { s.deposit.paid_at = new Date(Date.now() - 6 * 86_400_000).toISOString(); s.deposit.updated_ms = Date.now(); }
    if (scenario === 'international-card') s.deposit.country = 'US';
    if (scenario === 'dispute') s.hold.held = true;
    // The newest good rate is lower than the one the quote names.
    const lower = () => { const p = providerRow('1000'); s.now.rate = { ...rateRow(), id: '88888888-8888-4888-8888-888888888888', usd_to_ngn: p.usdToNgn, buy_rate: p.buyRate, sell_rate: p.sellRate, provider_updated_at: p.providerUpdatedAt, raw_main_response: p.rawMainResponse }; };
    if (scenario === 'no-rate') s.rate.refused_reason = 'below_official_rate' as any;
    if (scenario === 'high-rate-not-accepted') { lower(); s.rate.refused_reason = 'sudden_change' as any; }
    if (scenario === 'old-high-rate') { lower(); s.rate.fetched_at = new Date(Date.now() - 86_400_001); }
    if (scenario === 'wrong-naira') s.row.quote.netKobo++;
    if (scenario === 'old-rules') delete s.row.quote.pricing;
    if (scenario === 'future-price') s.row.quote.pricedAt = new Date(Date.now() + 60_000).toISOString();
    if (scenario === 'above-limit') { await expect(s.source.binding({ ...input, amountUsdCents: 25_001 })).rejects.toThrow(); return; }
    await expect(s.source.binding(input)).rejects.toThrow(); expect(s.db.query).toHaveBeenCalledWith('ROLLBACK'); expect(s.db.release).toHaveBeenCalledTimes(1);
  });
  test('missing ledger reservation cannot establish funds were locked', async () => {
    const s = setup(); expect(await s.source.payout({ reference } as any, 1)).toBeNull(); expect(await s.source.payout({ reference } as any, 0)).toBeNull();
  });
  test('the payout amount is worked out again, and nothing that differs is accepted', async () => {
    const s = setup(), b = await s.source.binding(input), { netKobo, totalFeeKobo } = netWithdrawalQuote(5_050_000); Object.assign(b, { minimumKobo: 4_900_000, maximumKobo: 5_500_000 });
    const meta = { dispatch: 'started', attempt: 1, authorityDigest: withdrawalDigest(b), payoutQuote: { ...s.row.quote } };
    s.ledger.push({ ...s.deposit, id: 'request', type: 'wallet_withdraw', status: 'pending', reference: b.reference, metadata: JSON.stringify(meta), ledger_order: '2', proven: false });
    const row = { metadata: JSON.stringify(meta), user_id: b.ownerId, person_id: b.ownerPersonId, active: true, user_status: 'ACTIVE', is_email_verified: true, recovery_cleared_at: new Date(0),
      is_verified: true, recipient_code: b.recipientCode, bank_id: input.bankAccountId, bank_version: new Date(1000), amount_usd_cents: b.amountUsdCents, amount_ngn_kobo: netKobo, status: 'pending', withdrawal_status: 'processing',
      withdrawal_owner: b.ownerId, withdrawal_usd: b.amountUsdCents, withdrawal_kobo: netKobo, withdrawal_reference: b.reference, locked_usd_cents: b.amountUsdCents, rate_id: RATE };
    const payout = (change: object = {}, attempt = 1) => { s.payout.row = { ...row, ...change }; return s.source.payout(b, attempt); };
    for (const bad of [{ withdrawal_owner: 'other' }, { withdrawal_usd: 1 }, { withdrawal_kobo: 1 }, { locked_usd_cents: 0 }, { is_email_verified: false }, { rate_id: 'other' }, { amount_ngn_kobo: netKobo + 1, withdrawal_kobo: netKobo + 1 },
      { metadata: JSON.stringify({ ...meta, dispatch: 'not_started' }) }, { metadata: JSON.stringify({ ...meta, authorityDigest: 'other' }) }, { metadata: 'broken' }]) expect(await payout(bad)).toBeNull();
    s.hold.held = true; expect(await payout()).toBeNull(); s.hold.held = false; s.rate.refused_reason = 'below_official_rate' as any; expect(await payout()).toBeNull(); s.rate.refused_reason = null;
    s.deposit.rate = '1000'; expect(await payout()).toBeNull(); s.deposit.rate = '2000';
    expect(await payout({}, 2)).toBeNull(); expect(await payout()).toEqual({ amountKobo: netKobo, feeKobo: totalFeeKobo, exchangeRateId: RATE });
    Object.assign(b, { minimumKobo: netKobo + 1 }); expect(await payout({ metadata: JSON.stringify({ ...meta, authorityDigest: withdrawalDigest(b) }) })).toBeNull();
  });
  test('the last good rate is used for 5 days and then nothing is priced', async () => {
    const aged = (days: number) => { const s = setup(), p = providerRow('1025.380711', Date.now() - days * 86_400_000); Object.assign(s.rate, { provider_updated_at: p.providerUpdatedAt, raw_main_response: p.rawMainResponse, fetched_at: p.providerUpdatedAt }); return s.source.binding(input); };
    expect(await aged(4.9)).toMatchObject({ reference }); await expect(aged(5)).rejects.toThrow();
  });
  test('current owned quote produces canonical destination and exact amount using read-only transaction', async () => {
    const s = setup(); const binding = await s.source.binding(input);
    expect(binding).toMatchObject({ reference, ownerId: input.userId, ownerPersonId: 'person', amountUsdCents: 5000, ...payoutRange(s.row.quote.netKobo) });
    expect(binding.destinationKey).toMatch(/^[a-f0-9]{64}$/); expect(JSON.stringify(binding)).not.toContain('0123456789');
    expect(s.db.query).toHaveBeenCalledWith('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); expect(s.db.query).toHaveBeenCalledWith('COMMIT');
  });
});
