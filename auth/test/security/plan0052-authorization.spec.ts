import { generateKeyPairSync, sign } from 'crypto';
import { FINANCIAL_SECURITY_POLICY as policy } from '../../../shared/src/financial-security/policy.config';
import { evaluateWithdrawal, FinancialProof, IndependentAssessment, independentReviewQuorum, ownerConfirmed, payoutWithinBinding, proofMessage, WithdrawalBinding, withdrawalBatchDigest, withdrawalDigest } from '../../../shared/src/financial-security/authorization';

describe('PLAN-0052 independent withdrawal authorization', () => {
  const now = 1_800_000_000_000;
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const keys = { auth: publicKey.export({ type: 'spki', format: 'pem' }).toString() };
  const binding: WithdrawalBinding = { reference: 'wd_reference', requestId: 'request', ownerId: 'owner', ownerPersonId: 'person-owner',
    destinationKey: 'canonical-bank-account', destinationVersion: 'destination-v1', recipientCode: 'RCP_123', amountUsdCents: 5000, minimumKobo: 490_000, maximumKobo: 550_000, quoteId: 'quote', environment: 'test', policyVersion: policy.version };
  const assessment = (overrides: Partial<IndependentAssessment> = {}): IndependentAssessment => ({ observedAt: now, digest: withdrawalDigest(binding),
    risk: 'standard', clearedFundsVerified: true, frozen: false, protectionHealthy: true, destinationVerifiedAt: now - policy.destinationCooldownMs,
    lastAccountRecoveryAt: null, ownerDayUsdCents: 0, destinationDayUsdCents: 0, platformHourUsdCents: 0, platformDayUsdCents: 0,
    outstandingUsdCents: 0, hotFloatUsdCents: 100_000, ...overrides });
  const proof = (overrides: Partial<FinancialProof> = {}): FinancialProof => {
    const p: FinancialProof = { version: 2, keyId: 'auth', purpose: 'owner_authorization', method: 'email', audience: 'financial-executor', environment: 'test',
      digest: withdrawalDigest(binding), actorId: 'owner', personId: 'person-owner', nonce: 'nonce', issuedAt: now, expiresAt: now + 60_000, signature: '', ...overrides };
    p.signature = sign(null, proofMessage(p), privateKey).toString('base64url'); return p;
  };
  const owner = (p: FinancialProof, against = binding, trusted: Record<string, string> = keys, recordedAt = now) => ownerConfirmed(against, { proof: p, recordedAt }, trusted);
  const review = (overrides: Partial<FinancialProof> = {}, recordedAt = now) => ({ proof: proof({ purpose: 'independent_review', method: 'device', ...overrides }), recordedAt });
  test.each([0, -1, 499, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1])('rejects invalid money %s', amountUsdCents => {
    expect(evaluateWithdrawal({ ...binding, amountUsdCents }, assessment(), now).outcome).toBe('deny');
  });
  test.each(['amountUsdCents', 'recipientCode', 'destinationVersion', 'quoteId', 'environment', 'minimumKobo', 'maximumKobo'] as const)('rejects changed %s', key => {
    const changed = { ...binding, [key]: typeof binding[key] === 'number' ? Number(binding[key]) + 1 : key === 'environment' ? 'live' : 'changed' } as WithdrawalBinding;
    expect(owner(proof(), changed)).toBe(false);
  });
  test.each([{ expiresAt: now }, { issuedAt: now + 1 }, { keyId: 'unknown' }, { actorId: 'other' }, { personId: 'other' },
    { purpose: 'independent_review' }, { method: 'totp' }, { method: 'device' }, { environment: 'live' }, { expiresAt: now + policy.proofLifetimeMs + 1 }])('rejects invalid signed proof %j', overrides => {
    expect(owner(proof(overrides as Partial<FinancialProof>))).toBe(false);
  });
  test('rejects forged signatures and untrusted keys', () => {
    expect(owner({ ...proof(), signature: 'A'.repeat(86) })).toBe(false);
    expect(owner(proof(), binding, {})).toBe(false);
  });
  test.each([{ frozen: true }, { protectionHealthy: false }, { clearedFundsVerified: false }, { observedAt: now - 30_001 },
    { observedAt: now + 1 }, { digest: 'wrong' }, { outstandingUsdCents: NaN }, { ownerDayUsdCents: -1 },
    { destinationVerifiedAt: now }, { lastAccountRecoveryAt: now }, { platformDayUsdCents: 250_000 }, { hotFloatUsdCents: 300_001 }])('holds unsafe assessment %j', overrides => {
    expect(evaluateWithdrawal(binding, assessment(overrides), now).outcome).toBe('hold');
  });
  test('denies risk and stale policy', () => {
    expect(evaluateWithdrawal(binding, assessment({ risk: 'deny' }), now).outcome).toBe('deny');
    expect(evaluateWithdrawal({ ...binding, policyVersion: 'old' }, assessment(), now).outcome).toBe('deny');
  });
  test('rejects beneficiary, revoked grant, consumed proof and multiple accounts of one human', () => {
    const ownerReview = review();
    expect(independentReviewQuorum(binding, [ownerReview], keys, now, 1, new Map([['owner', 'person-owner']]), new Set())).toBe(false);
    const a = review({ actorId: 'a', personId: 'person-a' });
    const b = review({ actorId: 'b', personId: 'person-a', nonce: 'b' });
    const grants = new Map([['a', 'person-a'], ['b', 'person-a']]);
    expect(independentReviewQuorum(binding, [a, b], keys, now, 2, grants, new Set())).toBe(false);
    expect(independentReviewQuorum(binding, [a], keys, now, 1, new Map(), new Set())).toBe(false);
    expect(independentReviewQuorum(binding, [a], keys, now, 1, grants, new Set(['nonce']))).toBe(false);
  });
  test('configuration cannot be mutated and withdrawals are open in both environments', () => {
    expect(Object.isFrozen(policy)).toBe(true); expect(Object.isFrozen(policy.recipients)).toBe(true);
    expect(policy.executionEnabled).toBe(true); expect(Object.isFrozen(policy.releasedEnvironments)).toBe(true);
    expect(policy.releasedEnvironments).toEqual(['test', 'live']);
    expect(policy.recipients).toEqual(['jed@crimfig.com', 'jedacctwo@gmail.com']);
  });
  test('valid proof verifies and policy requires review, never authorizes execution itself', () => {
    expect(owner(proof())).toBe(true);
    expect(evaluateWithdrawal(binding, assessment(), now)).toEqual({ outcome: 'review', reviewers: 1, digest: withdrawalDigest(binding) });
    expect(evaluateWithdrawal(binding, assessment({ risk: 'elevated' }), now)).toMatchObject({ outcome: 'review', reviewers: 2 });
    expect(evaluateWithdrawal(binding, assessment({ ownerDayUsdCents: 45_000 }), now).outcome).toBe('review');
    expect(evaluateWithdrawal(binding, assessment({ ownerDayUsdCents: 45_001 }), now).outcome).toBe('hold');
  });
  test('accepts two independently granted distinct reviewers', () => {
    const proofs = ['a', 'b'].map(id => review({ actorId: id, personId: `person-${id}`, nonce: id }));
    expect(independentReviewQuorum(binding, proofs, keys, now, 2, new Map([['a', 'person-a'], ['b', 'person-b']]), new Set())).toBe(true);
  });
  test('the emailed confirmation keeps counting after its own few minutes, if it was valid when recorded', () => {
    expect(owner(proof(), binding, keys, now + 59_999)).toBe(true); expect(owner(proof(), binding, keys, now + 60_000)).toBe(false);
  });
  test('an approval lasts 48 hours, and only from a registered computer', () => {
    const grants = new Map([['a', 'person-a']]), a = review({ actorId: 'a', personId: 'person-a', nonce: 'a' });
    const counts = (reviews: ReturnType<typeof review>[], at: number) => independentReviewQuorum(binding, reviews, keys, at, 1, grants, new Set());
    expect(policy.approvalLifetimeMs).toBe(48 * 3_600_000); expect(counts([a], now + policy.approvalLifetimeMs)).toBe(true); expect(counts([a], now + policy.approvalLifetimeMs + 1)).toBe(false);
    expect(counts([a], now - 1)).toBe(false);
    for (const method of ['totp', 'email'] as const) expect(counts([review({ actorId: 'a', personId: 'person-a', method })], now)).toBe(false);
  });
  test('one code covers exactly the selected withdrawals, in any order', () => {
    const [a, b, c] = ['a', 'b', 'c'].map(x => x.repeat(64));
    expect(withdrawalBatchDigest('test', [a, b])).toBe(withdrawalBatchDigest('test', [b, a]));
    expect(new Set([['test', [a, b]], ['test', [a]], ['test', [a, c]], ['live', [a, b]]].map(([e, d]) => withdrawalBatchDigest(e as string, d as string[]))).size).toBe(4);
    for (const bad of [[], [a, a], ['short'], Array.from({ length: policy.approvalBatchLimit + 1 }, (_, i) => i.toString(16).padStart(64, '0'))]) expect(() => withdrawalBatchDigest('test', bad)).toThrow();
  });
  test('the payout must stay inside the range the owner confirmed', () => {
    const payout = (amountKobo: number) => payoutWithinBinding(binding, { amountKobo, feeKobo: 5000, exchangeRateId: 'fx' });
    expect([489_999, 490_000, 550_000, 550_001, 500_000.5, NaN].map(payout)).toEqual([false, true, true, false, false, false]);
    expect(payoutWithinBinding(binding, null)).toBe(false); expect(() => withdrawalDigest({ ...binding, minimumKobo: 550_001 })).toThrow();
  });
});
