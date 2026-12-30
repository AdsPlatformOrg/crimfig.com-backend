jest.mock('../../../shared/src/financial-security/policy.config', () => {
  const actual = jest.requireActual('../../../shared/src/financial-security/policy.config');
  const released = { ...actual.FINANCIAL_SECURITY_POLICY, executionEnabled: true, releasedEnvironments: ['test'] };
  return { ...actual, FINANCIAL_SECURITY_POLICY: released, withdrawalReleased: (environment: string) => actual.withdrawalReleased(environment, released) };
});
import { generateKeyPairSync, sign } from 'crypto';
import { FINANCIAL_SECURITY_POLICY as policy } from '../../../shared/src/financial-security/policy.config';
import { FinancialProof, proofMessage, WithdrawalBinding, withdrawalDigest } from '../../../shared/src/financial-security/authorization';
import { IndependentWithdrawalExecutor } from '../../../shared/src/financial-security/executor';

import { ProviderRefusedError } from '../../../shared/src/financial-security/paystack-adapter';

describe('PLAN-0052 executor side-effect boundaries (test-only release policy)', () => {
  const now = 1_800_000_000_000;
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const keys = { auth: publicKey.export({ type: 'spki', format: 'pem' }).toString() };
  const binding: WithdrawalBinding = { reference: `wd_${'a'.repeat(40)}`, requestId: 'request', ownerId: 'owner', ownerPersonId: 'owner-person',
    destinationKey: 'canonical-bank-account', destinationVersion: 'v1', recipientCode: 'recipient', amountUsdCents: 5000, minimumKobo: 490_000, maximumKobo: 550_000, quoteId: 'quote', environment: 'test', policyVersion: policy.version };
  const payout = { amountKobo: 500_000, feeKobo: 5000, exchangeRateId: 'rate' };
  function proof(actorId: string, purpose: FinancialProof['purpose']): FinancialProof {
    const p: FinancialProof = { version: 2, keyId: 'auth', purpose, method: purpose === 'owner_authorization' ? 'email' : 'device', audience: 'financial-executor', environment: 'test',
      digest: withdrawalDigest(binding), actorId, personId: `${actorId}-person`, nonce: actorId, issuedAt: now, expiresAt: now + 60_000, signature: '' };
    p.signature = sign(null, proofMessage(p), privateKey).toString('base64url'); return p;
  }
  function setup() {
    const record = { binding, owner: { proof: proof('owner', 'owner_authorization'), recordedAt: now } as any, reviews: [{ proof: proof('reviewer', 'independent_review'), recordedAt: now }], state: 'pending', payout: null, closedAttempt: 0 };
    const tx = { load: jest.fn().mockResolvedValue(record), assess: jest.fn().mockResolvedValue({ observedAt: now, digest: withdrawalDigest(binding),
      risk: 'standard', clearedFundsVerified: true, frozen: false, protectionHealthy: true, destinationVerifiedAt: now - policy.destinationCooldownMs,
      lastAccountRecoveryAt: null, ownerDayUsdCents: 0, destinationDayUsdCents: 0, platformHourUsdCents: 0, platformDayUsdCents: 0, outstandingUsdCents: 0, hotFloatUsdCents: 50_000 }),
      reviewKeys: jest.fn().mockResolvedValue(keys), platformAdmins: jest.fn().mockResolvedValue(new Map([['reviewer', 'reviewer-person']])), consumedNonces: jest.fn().mockResolvedValue(new Set()),
      claim: jest.fn().mockResolvedValue(undefined), closeAttempt: jest.fn().mockResolvedValue(undefined), audit: jest.fn().mockResolvedValue(undefined) };
    const store = { transaction: jest.fn(async work => work(tx)), recordSubmission: jest.fn().mockResolvedValue(undefined), recordUnknown: jest.fn().mockResolvedValue(undefined), recordRefused: jest.fn().mockResolvedValue(undefined), recordLowBalance: jest.fn().mockResolvedValue(undefined) };
    const adapter = { balanceKobo: jest.fn().mockResolvedValue(505_000), submit: jest.fn().mockResolvedValue({ reference: binding.reference, digest: withdrawalDigest(binding), receipt: 'provider-receipt' }) };
    const readiness = { independentlyVerified: jest.fn().mockResolvedValue(true) };
    return { tx, store, adapter, readiness, record, executor: new IndependentWithdrawalExecutor(store, adapter, readiness, keys, () => now) };
  }
  test('invalid references cannot touch authority or provider', async () => {
    const s = setup(); await expect(s.executor.execute('invalid', payout, 1)).rejects.toThrow();
    expect(s.store.transaction).not.toHaveBeenCalled(); expect(s.adapter.submit).not.toHaveBeenCalled();
  });
  test.each([{ environment: 'live' as const }])('%j is not released and cannot claim or send', async change => {
    const s = setup(); s.record.binding = { ...binding, ...change };
    expect(await s.executor.execute(binding.reference, payout, 1)).toMatchObject({ state: 'held', reason: 'outside_release_scope' });
    expect(s.tx.claim).not.toHaveBeenCalled(); expect(s.adapter.submit).not.toHaveBeenCalled();
  });
  test('missing independent readiness holds without reservations or provider writes', async () => {
    const s = setup(); s.readiness.independentlyVerified.mockResolvedValue(false);
    expect(await s.executor.execute(binding.reference, payout, 1)).toMatchObject({ state: 'held' });
    expect(s.store.transaction).not.toHaveBeenCalled(); expect(s.adapter.submit).not.toHaveBeenCalled();
  });
  test.each(['owner-proof', 'owner-missing', 'owner-totp', 'reviewer', 'review-too-old', 'replay', 'review-replay', 'risk', 'closed-attempt', 'already-started'])('blocks %s before claim/provider side effects', async kind => {
    const s = setup();
    if (kind === 'owner-proof') s.record.owner.proof.signature = 'A'.repeat(86);
    if (kind === 'owner-missing') s.record.owner = null;
    if (kind === 'owner-totp') s.record.owner.proof.method = 'totp';
    if (kind === 'review-too-old') s.record.reviews[0].recordedAt = now - policy.approvalLifetimeMs - 1;
    if (kind === 'review-replay') s.tx.consumedNonces.mockResolvedValue(new Set(['reviewer']));
    if (kind === 'closed-attempt') s.record.closedAttempt = 1;
    if (kind === 'reviewer') s.tx.platformAdmins.mockResolvedValue(new Map());
    if (kind === 'replay') s.tx.consumedNonces.mockResolvedValue(new Set(['owner']));
    if (kind === 'risk') s.tx.assess.mockResolvedValue({});
    if (kind === 'already-started') s.record.state = 'started';
    expect((await s.executor.execute(binding.reference, payout, 1)).state).toBe(kind === 'already-started' ? 'recovery_required' : 'held');
    expect(s.tx.claim).not.toHaveBeenCalled(); expect(s.adapter.submit).not.toHaveBeenCalled();
  });
  test.each([{ amountKobo: 489_999 }, { amountKobo: 550_001 }, { amountKobo: NaN }, { feeKobo: -1 }, { exchangeRateId: '' }])('a payout outside what was approved is never sent %j', async change => {
    const s = setup(); expect(await s.executor.execute(binding.reference, { ...payout, ...change }, 1)).toMatchObject({ state: 'held', reason: 'payout_outside_approved_range' });
    expect(s.tx.claim).not.toHaveBeenCalled(); expect(s.adapter.submit).not.toHaveBeenCalled();
  });
  test('closing an attempt works only before it starts', async () => {
    const s = setup(); expect(await s.executor.release(binding.reference, 1)).toEqual({ released: true, state: 'pending' }); expect(s.tx.closeAttempt).toHaveBeenCalledWith(binding.reference, 1);
    for (const state of ['started', 'unknown', 'submitted']) { s.record.state = state; expect(await s.executor.release(binding.reference, 2)).toEqual({ released: false, state }); }
    expect(s.tx.closeAttempt).toHaveBeenCalledTimes(1); await expect(s.executor.release(binding.reference, 0)).rejects.toThrow();
  });
  test('transaction failure never calls provider', async () => {
    const s = setup(); s.tx.audit.mockRejectedValue(new Error('audit unavailable'));
    await expect(s.executor.execute(binding.reference, payout, 1)).rejects.toThrow(); expect(s.adapter.submit).not.toHaveBeenCalled();
  });
  test('authorization expiring while checks wait cannot be claimed or sent', async () => {
    const s = setup(); let reads = 0;
    const executor = new IndependentWithdrawalExecutor(s.store, s.adapter, s.readiness, keys, () => reads++ === 0 ? now : now + policy.assessmentLifetimeMs + 1);
    expect(await executor.execute(binding.reference, payout, 1)).toMatchObject({ state: 'held', reason: 'authorization_expired_before_claim' });
    expect(s.tx.claim).not.toHaveBeenCalled(); expect(s.adapter.submit).not.toHaveBeenCalled();
  });
  test('ambiguous submission never retries or refunds', async () => {
    const s = setup(); s.adapter.submit.mockRejectedValue(new Error('timeout'));
    expect(await s.executor.execute(binding.reference, payout, 1)).toMatchObject({ state: 'unknown' });
    expect(s.adapter.submit).toHaveBeenCalledTimes(1); expect(s.store.recordSubmission).not.toHaveBeenCalled(); expect(s.store.recordUnknown).toHaveBeenCalledTimes(1);
  });
  test('a balance that cannot cover the payout and its fee, or cannot be read, starts nothing', async () => {
    const s = setup(); s.adapter.balanceKobo.mockResolvedValue(504_999);
    expect(await s.executor.execute(binding.reference, payout, 1)).toMatchObject({ state: 'held', reason: 'low_balance' }); expect(s.store.recordLowBalance).toHaveBeenCalledTimes(1);
    s.adapter.balanceKobo.mockRejectedValue(new Error('down')); expect(await s.executor.execute(binding.reference, payout, 1)).toMatchObject({ state: 'held', reason: 'provider_unavailable' });
    expect(s.tx.claim).not.toHaveBeenCalled(); expect(s.adapter.submit).not.toHaveBeenCalled();
  });
  test('a clear refusal is recorded as refused, never as sent', async () => {
    const s = setup(); s.adapter.submit.mockRejectedValue(new ProviderRefusedError('no'));
    expect(await s.executor.execute(binding.reference, payout, 1)).toMatchObject({ state: 'unknown', reason: 'provider_refused' });
    expect(s.store.recordRefused).toHaveBeenCalledTimes(1); expect(s.store.recordUnknown).not.toHaveBeenCalled(); expect(s.adapter.submit).toHaveBeenCalledTimes(1);
  });
  test('unbound receipt cannot become submitted', async () => {
    const s = setup(); s.adapter.submit.mockResolvedValue({ reference: 'other', digest: withdrawalDigest(binding), receipt: 'receipt' });
    expect(await s.executor.execute(binding.reference, payout, 1)).toMatchObject({ state: 'unknown' }); expect(s.store.recordSubmission).not.toHaveBeenCalled();
  });
  test('claims authorization durably before one provider write', async () => {
    const s = setup(); expect(await s.executor.execute(binding.reference, payout, 1)).toMatchObject({ state: 'submitted' });
    expect(s.tx.claim).toHaveBeenCalledWith(binding, payout, ['owner', 'reviewer']); expect(s.adapter.submit).toHaveBeenCalledWith(binding, payout);
    expect(s.tx.claim.mock.invocationCallOrder[0]).toBeLessThan(s.adapter.submit.mock.invocationCallOrder[0]);
    expect(s.adapter.submit).toHaveBeenCalledTimes(1); expect(s.store.recordUnknown).not.toHaveBeenCalled();
  });
});
