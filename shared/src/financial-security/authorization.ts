import { createHash, createPublicKey, verify } from 'crypto';
import { FINANCIAL_SECURITY_POLICY as policy } from './policy.config';

/** What the owner confirms and an admin approves. Fixed-field serialization deliberately excludes caller-defined metadata.
 * The exact naira amount is set when the payout is sent and must stay inside this signed range. */
export interface WithdrawalBinding {
  reference: string; requestId: string; ownerId: string; ownerPersonId: string;
  destinationKey: string; destinationVersion: string; recipientCode: string; amountUsdCents: number;
  minimumKobo: number; maximumKobo: number; quoteId: string;
  environment: 'test' | 'live'; policyVersion: string;
}
/** Set once, when the payout is claimed for sending. */
export interface PayoutTerms { amountKobo: number; feeKobo: number; exchangeRateId: string }
const fields: (keyof WithdrawalBinding)[] = ['reference', 'requestId', 'ownerId', 'ownerPersonId',
  'destinationKey', 'destinationVersion', 'recipientCode', 'amountUsdCents', 'minimumKobo', 'maximumKobo',
  'quoteId', 'environment', 'policyVersion'];
export function withdrawalDigest(binding: WithdrawalBinding): string {
  if (!binding || fields.some(key => binding[key] === undefined)) throw new Error('Incomplete withdrawal binding');
  for (const key of fields) {
    const value = binding[key];
    if (['amountUsdCents', 'minimumKobo', 'maximumKobo'].includes(key)) {
      if (!Number.isSafeInteger(value) || Number(value) < 1) throw new Error('Invalid monetary binding');
    } else if (typeof value !== 'string' || !value.trim() || value.length > 256) throw new Error('Invalid binding identifier');
  }
  if (binding.minimumKobo > binding.maximumKobo) throw new Error('Invalid monetary binding');
  if (!['test', 'live'].includes(binding.environment)) throw new Error('Invalid environment');
  return createHash('sha256').update(JSON.stringify(['withdrawal-v2', 'paystack', 'NGN', ...fields.map(key => binding[key])])).digest('hex');
}
/** One admin code covers exactly this set of withdrawals, in any order. */
export function withdrawalBatchDigest(environment: string, digests: readonly string[]): string {
  if (!['test', 'live'].includes(environment) || !Array.isArray(digests) || !digests.length || digests.length > policy.approvalBatchLimit
    || digests.some(d => typeof d !== 'string' || !/^[a-f0-9]{64}$/.test(d)) || new Set(digests).size !== digests.length) throw new Error('Invalid approval selection');
  return createHash('sha256').update(JSON.stringify(['withdrawal-batch-v1', environment, ...[...digests].sort()])).digest('hex');
}
export function payoutWithinBinding(binding: WithdrawalBinding, payout: PayoutTerms | null | undefined): payout is PayoutTerms {
  return !!payout && Number.isSafeInteger(payout.amountKobo) && payout.amountKobo >= binding.minimumKobo && payout.amountKobo <= binding.maximumKobo
    && Number.isSafeInteger(payout.feeKobo) && payout.feeKobo >= 0 && typeof payout.exchangeRateId === 'string' && !!payout.exchangeRateId;
}

/** email: code sent to the owner. totp: authenticator app. device: a reviewer's registered computer. */
export type ProofMethod = 'email' | 'totp' | 'device';
export interface FinancialProof {
  version: 2; keyId: string; purpose: 'owner_authorization' | 'independent_review'; method: ProofMethod;
  audience: 'financial-executor'; environment: 'test' | 'live'; digest: string;
  actorId: string; personId: string; nonce: string; issuedAt: number; expiresAt: number;
  signature: string;
}
/** A proof counts only if it was valid when the authority itself recorded it. */
export interface RecordedProof { proof: FinancialProof; recordedAt: number }
export function proofMessage(proof: Omit<FinancialProof, 'signature'>): Buffer {
  return Buffer.from(JSON.stringify(['financial-proof-v2', proof.version, proof.keyId, proof.purpose, proof.method,
    proof.audience, proof.environment, proof.digest, proof.actorId, proof.personId, proof.nonce, proof.issuedAt, proof.expiresAt]));
}
export interface ExpectedProof { digest: string; environment: string; purpose: FinancialProof['purpose']; method: ProofMethod }
/** Public keys must come from independently managed trust configuration, never request data. */
export function verifyFinancialProof(proof: FinancialProof, expected: ExpectedProof, keys: Readonly<Record<string, string>>, at: number): boolean {
  try {
    if (!Number.isSafeInteger(at) || proof.version !== 2 || proof.purpose !== expected.purpose || proof.method !== expected.method
      || proof.audience !== 'financial-executor' || proof.environment !== expected.environment || proof.digest !== expected.digest
      || !Number.isSafeInteger(proof.issuedAt) || !Number.isSafeInteger(proof.expiresAt)
      || proof.issuedAt > at || proof.expiresAt <= at
      || proof.expiresAt <= proof.issuedAt || proof.expiresAt - proof.issuedAt > policy.proofLifetimeMs
      || ![proof.actorId, proof.personId, proof.nonce, proof.keyId].every(v => typeof v === 'string' && v.length > 0 && v.length <= 256)
      || !Object.prototype.hasOwnProperty.call(keys, proof.keyId)
      || !/^[A-Za-z0-9_-]{86}$/.test(proof.signature)) return false;
    const key = createPublicKey(keys[proof.keyId]);
    return key.asymmetricKeyType === 'ed25519' && verify(null, proofMessage(proof), key, Buffer.from(proof.signature, 'base64url'));
  } catch { return false; }
}
/** The owner's own confirmation. Only the email method is accepted. */
export function ownerConfirmed(binding: WithdrawalBinding, owner: RecordedProof | null | undefined, keys: Readonly<Record<string, string>>): boolean {
  return !!owner?.proof && owner.proof.actorId === binding.ownerId && owner.proof.personId === binding.ownerPersonId
    && verifyFinancialProof(owner.proof, { digest: withdrawalDigest(binding), environment: binding.environment, purpose: 'owner_authorization', method: 'email' }, keys, owner.recordedAt);
}

export interface IndependentAssessment {
  observedAt: number; digest: string; risk: 'standard' | 'elevated' | 'deny';
  clearedFundsVerified: boolean; frozen: boolean; protectionHealthy: boolean;
  destinationVerifiedAt: number; lastAccountRecoveryAt: number | null;
  ownerDayUsdCents: number; destinationDayUsdCents: number; platformHourUsdCents: number;
  platformDayUsdCents: number; outstandingUsdCents: number; hotFloatUsdCents: number;
}
export type PolicyDecision = { outcome: 'deny' | 'hold'; reason: string } | { outcome: 'review'; reviewers: 1 | 2; digest: string };
/** One admin is enough after a recent account change only while the person's total for the day stays small. */
export const reviewersRequired = (amountUsdCents: number, elevated: boolean, ownerDayUsdCents?: number): 1 | 2 =>
  amountUsdCents > policy.secondReviewerAboveUsdCents || (elevated && !(amountUsdCents + ownerDayUsdCents! <= policy.recentChangeSingleReviewerDayUsdCents)) ? 2 : 1;
/** Assessment/exposure must be loaded by the authority under its allocation lock, never supplied by public Billing callers.
 * The best outcome is 'review': no amount is ever sent without an admin. */
export function evaluateWithdrawal(binding: WithdrawalBinding, assessment: IndependentAssessment | null, now: number): PolicyDecision {
  let digest: string;
  try { digest = withdrawalDigest(binding); } catch { return { outcome: 'deny', reason: 'invalid_intent' }; }
  if (!Number.isSafeInteger(now) || binding.policyVersion !== policy.version) return { outcome: 'deny', reason: 'stale_policy' };
  if (binding.amountUsdCents < policy.minimumWithdrawalUsdCents) return { outcome: 'deny', reason: 'below_minimum' };
  if (!assessment || assessment.digest !== digest || !Number.isSafeInteger(assessment.observedAt)
    || assessment.observedAt > now || now - assessment.observedAt > policy.assessmentLifetimeMs) return { outcome: 'hold', reason: 'assessment_unavailable' };
  if (assessment.frozen !== false) return { outcome: 'hold', reason: 'frozen' };
  if (assessment.protectionHealthy !== true) return { outcome: 'hold', reason: 'protection_unavailable' };
  if (assessment.clearedFundsVerified !== true) return { outcome: 'hold', reason: 'funds_not_cleared' };
  if (!['standard', 'elevated'].includes(assessment.risk)) return { outcome: 'deny', reason: 'risk_denied' };
  if (!Number.isSafeInteger(assessment.destinationVerifiedAt) || assessment.destinationVerifiedAt <= 0
    || now - assessment.destinationVerifiedAt < policy.destinationCooldownMs) return { outcome: 'hold', reason: 'new_bank_account' };
  if (assessment.lastAccountRecoveryAt !== null && (!Number.isSafeInteger(assessment.lastAccountRecoveryAt)
    || assessment.lastAccountRecoveryAt <= 0 || now - assessment.lastAccountRecoveryAt < policy.recoveryCooldownMs)) return { outcome: 'hold', reason: 'recent_account_change' };
  const counters = ['ownerDayUsdCents', 'destinationDayUsdCents', 'platformHourUsdCents', 'platformDayUsdCents', 'outstandingUsdCents', 'hotFloatUsdCents'] as const;
  if (counters.some(key => !Number.isSafeInteger(assessment[key]) || assessment[key] < 0)) return { outcome: 'hold', reason: 'invalid_exposure' };
  if (binding.amountUsdCents > policy.withdrawalUsdCents || assessment.hotFloatUsdCents > policy.hotFloatUsdCents
    || counters.filter(key => key !== 'hotFloatUsdCents').some(key => binding.amountUsdCents > policy[key] - assessment[key])) return { outcome: 'hold', reason: 'limit_reached' };
  return { outcome: 'review', reviewers: reviewersRequired(binding.amountUsdCents, assessment.risk === 'elevated', assessment.ownerDayUsdCents), digest };
}

/** Reviews that still count: signed by a registered computer, by a current admin who is not the owner, recently enough. */
export function validReviews(binding: WithdrawalBinding, reviews: readonly RecordedProof[], keys: Readonly<Record<string, string>>,
  now: number, activePlatformAdmins: ReadonlyMap<string, string>, consumedNonces: ReadonlySet<string>): FinancialProof[] {
  const digest = withdrawalDigest(binding);
  return reviews.filter(({ proof, recordedAt }) => Number.isSafeInteger(recordedAt) && recordedAt <= now && now - recordedAt <= policy.approvalLifetimeMs
    && verifyFinancialProof(proof, { digest, environment: binding.environment, purpose: 'independent_review', method: 'device' }, keys, recordedAt)
    && proof.actorId !== binding.ownerId && proof.personId !== binding.ownerPersonId
    && activePlatformAdmins.get(proof.actorId) === proof.personId && !consumedNonces.has(proof.nonce)).map(review => review.proof);
}
/** Cryptographic validity alone is insufficient: grant and nonce checks are independently reloaded at consumption. */
export function independentReviewQuorum(binding: WithdrawalBinding, reviews: readonly RecordedProof[], keys: Readonly<Record<string, string>>,
  now: number, required: 1 | 2, activePlatformAdmins: ReadonlyMap<string, string>, consumedNonces: ReadonlySet<string>): boolean {
  if (required !== 1 && required !== 2) return false;
  return new Set(validReviews(binding, reviews, keys, now, activePlatformAdmins, consumedNonces).map(proof => proof.personId)).size >= required;
}
