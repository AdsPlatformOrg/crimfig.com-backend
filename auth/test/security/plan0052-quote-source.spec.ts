jest.mock('@crimfig/shared', () => ({ ...jest.requireActual('../../../shared/src/financial-security/policy.config'), ...jest.requireActual('../../../shared/src/financial-security/authorization') }));
import { createHash } from 'crypto';
import { withdrawalDigest } from '../../../shared/src/financial-security/authorization';
import { netWithdrawalQuote } from '../../../api/billing-api/src/modules/withdrawals/withdrawal-fees';
import { PostgresQuoteSource } from '../../../api/billing-api/src/financial-security/quote-source';
describe('PLAN-0052 independent read model', () => {
  const input = { userId: '11111111-1111-4111-8111-111111111111', requestId: '22222222-2222-4222-8222-222222222222', quoteId: '33333333-3333-4333-8333-333333333333', bankAccountId: '44444444-4444-4444-8444-444444444444', amountUsdCents: 5000 };
  const reference = 'wd_' + createHash('sha256').update(input.userId + ':' + input.requestId).digest('hex').slice(0, 40);
  function setup() {
    const row: any = { status: 'ACTIVE', is_email_verified: true, active: true, is_verified: true, person_id: 'person', recovery_cleared_at: new Date(0),
      recipient_code: 'RCP_1', bank_code: '001', account_number: '0123456789', bank_version: new Date(1000),
      quote: { ...input, reference, requestId: input.requestId, recipientCode: 'RCP_1', netKobo: 500000, totalFeeKobo: 5000, rateId: 'rate', domain: 'test', expiresAt: new Date(Date.now() + 60000).toISOString() } };
    const wallet = { balance_usd_cents: 5000, locked_usd_cents: 0 }, money: any = { proven: '5000', spent: '0', other_pending: '0', this_pending: '0', metadata: null };
    const db = { query: jest.fn(async (query: string) => ({ rows: query.startsWith('SELECT e.') ? [row] : query.startsWith('SELECT balance') ? [wallet] : query.startsWith('SELECT') ? [money] : [] })), release: jest.fn() };
    const pool = { connect: jest.fn().mockResolvedValue(db), query: jest.fn().mockResolvedValue({ rows: [] }) };
    return { row, wallet, money, db, pool, source: new PostgresQuoteSource(pool as any) };
  }
  test('invalid input cannot access the read source', async () => {
    const s = setup(); await expect(s.source.binding({ ...input, userId: 'forged' })).rejects.toThrow(); expect(s.pool.connect).not.toHaveBeenCalled();
  });
  test.each(['suspended', 'changed-recipient', 'wrong-amount', 'expired', 'recovery-hold', 'email-not-verified', 'stopped-identity', 'new-bank', 'low-balance', 'unproven-money', 'above-limit'])('rejects %s source facts without a binding', async scenario => {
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
    if (scenario === 'unproven-money') s.money.proven = '4999';
    if (scenario === 'above-limit') { await expect(s.source.binding({ ...input, amountUsdCents: 25_001 })).rejects.toThrow(); return; }
    await expect(s.source.binding(input)).rejects.toThrow(); expect(s.db.query).toHaveBeenCalledWith('ROLLBACK'); expect(s.db.release).toHaveBeenCalledTimes(1);
  });
  test('missing ledger reservation cannot establish funds were locked', async () => {
    const s = setup(); expect(await s.source.payout({ reference } as any, 1)).toBeNull(); expect(await s.source.payout({ reference } as any, 0)).toBeNull();
  });
  test('the payout amount is worked out again, and nothing that differs is accepted', async () => {
    const s = setup(), b = await s.source.binding(input), { netKobo, totalFeeKobo } = netWithdrawalQuote(5_050_000); Object.assign(b, { minimumKobo: 4_900_000, maximumKobo: 5_500_000 });
    const meta = { dispatch: 'started', attempt: 1, authorityDigest: withdrawalDigest(b), payoutQuote: { quoteId: b.quoteId, rateId: 'rate', netKobo, totalFeeKobo } };
    const row = { metadata: JSON.stringify(meta), user_id: b.ownerId, person_id: b.ownerPersonId, active: true, user_status: 'ACTIVE', is_email_verified: true, recovery_cleared_at: new Date(0),
      is_verified: true, recipient_code: b.recipientCode, bank_id: input.bankAccountId, bank_version: new Date(1000), amount_usd_cents: b.amountUsdCents, amount_ngn_kobo: netKobo, status: 'pending', withdrawal_status: 'processing',
      withdrawal_owner: b.ownerId, withdrawal_usd: b.amountUsdCents, withdrawal_kobo: netKobo, withdrawal_reference: b.reference, locked_usd_cents: b.amountUsdCents, rate_id: 'rate', usd_to_ngn: '1010', rate_source: 'exchangerate_api', fetched_at: new Date() };
    const payout = (change: object = {}, attempt = 1) => { s.pool.query.mockResolvedValue({ rows: [{ ...row, ...change }] }); return s.source.payout(b, attempt); };
    for (const bad of [{ withdrawal_owner: 'other' }, { withdrawal_usd: 1 }, { withdrawal_kobo: 1 }, { locked_usd_cents: 0 }, { is_email_verified: false }, { usd_to_ngn: '1011' }, { rate_source: 'manual' }, { fetched_at: new Date(0) },
      { metadata: JSON.stringify({ ...meta, dispatch: 'not_started' }) }, { metadata: JSON.stringify({ ...meta, authorityDigest: 'other' }) }, { metadata: 'broken' }]) expect(await payout(bad)).toBeNull();
    expect(await payout({}, 2)).toBeNull(); expect(await payout()).toEqual({ amountKobo: netKobo, feeKobo: totalFeeKobo, exchangeRateId: 'rate' });
    Object.assign(b, { minimumKobo: netKobo + 1 }); expect(await payout({ metadata: JSON.stringify({ ...meta, authorityDigest: withdrawalDigest(b) }) })).toBeNull();
  });
  test('current owned quote produces canonical destination and exact amount using read-only transaction', async () => {
    const s = setup(); const binding = await s.source.binding(input);
    expect(binding).toMatchObject({ reference, ownerId: input.userId, ownerPersonId: 'person', amountUsdCents: 5000, minimumKobo: 490_000, maximumKobo: 550_000 });
    expect(binding.destinationKey).toMatch(/^[a-f0-9]{64}$/); expect(JSON.stringify(binding)).not.toContain('0123456789');
    expect(s.db.query).toHaveBeenCalledWith('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); expect(s.db.query).toHaveBeenCalledWith('COMMIT');
  });
});
