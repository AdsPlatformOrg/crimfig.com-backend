import { createPrivateKey, randomUUID, sign } from 'crypto';
import { FinancialProof, ProofMethod, proofMessage } from './authorization';
import { ChallengeItem, proposalDigest } from './challenge-proposal';
import { FINANCIAL_SECURITY_POLICY as policy } from './policy.config';

export interface FinancialChallenge {
  id: string; actorId: string; personId: string; purpose: FinancialProof['purpose']; environment: 'test' | 'live'; policyVersion: string;
  items: ChallengeItem[]; expiresAt: number; attempts: number; consumed: boolean;
}
export interface ChallengeTransaction {
  loadForUpdate(id: string): Promise<FinancialChallenge | null>;
  /** Re-read active identity, independent person mapping, grant and account-recovery cooldown. */
  eligible(challenge: FinancialChallenge, now: number): Promise<boolean>;
  incrementAttempts(id: string): Promise<void>;
  /** Owners only. The code sent to the verified address for this one challenge. */
  consumeEmailCode(challenge: FinancialChallenge, code: string): Promise<boolean>;
  /** Admins only; atomically consume device + time step. Backup and login codes cannot authorize money. */
  consumeFinancialTotp(actorId: string, code: string, now: number): Promise<boolean>;
  complete(id: string, proof: FinancialProof): Promise<void>;
}
export interface FinancialChallengeStore {
  transaction<T>(work: (tx: ChallengeTransaction) => Promise<T>): Promise<T>;
}
/** The purpose fixes the method, so an email code can never approve a payout. */
export const proofMethod = (purpose: FinancialProof['purpose']): ProofMethod => purpose === 'owner_authorization' ? 'email' : 'totp';
/** Auth-only composition: signing private key must never be deployed to Billing or the executor. */
export class FinancialProofIssuer {
  constructor(private readonly store: FinancialChallengeStore, private readonly keyId: string,
    private readonly privateKeyPem: string, private readonly clock: () => number = Date.now) {}
  async confirm(actorId: string, challengeId: string, code: string): Promise<FinancialProof> {
    if (!actorId || !challengeId || !/^\d{6}$/.test(code)) throw new Error('Invalid transaction authorization');
    const key = createPrivateKey(this.privateKeyPem);
    if (key.asymmetricKeyType !== 'ed25519' || !/^[A-Za-z0-9_-]{1,64}$/.test(this.keyId)) throw new Error('Financial signing authority unavailable');
    const result = await this.store.transaction(async tx => {
      const challenge = await tx.loadForUpdate(challengeId);
      const now = this.clock();
      if (!challenge || challenge.actorId !== actorId || challenge.consumed || !Number.isSafeInteger(challenge.attempts)
        || challenge.attempts < 0 || challenge.attempts >= 5 || !Number.isSafeInteger(now) || !Number.isSafeInteger(challenge.expiresAt)
        || challenge.expiresAt <= now || challenge.policyVersion !== policy.version || !challenge.items.length) return null;
      const own = challenge.items.every(item => item.ownerId === actorId && item.ownerPersonId === challenge.personId);
      const independent = challenge.items.every(item => item.ownerId !== actorId && item.ownerPersonId !== challenge.personId);
      if (challenge.purpose === 'owner_authorization' ? !own : challenge.purpose !== 'independent_review' || !independent) return null;
      if (!await tx.eligible(challenge, now)) return null;
      const digest = proposalDigest(challenge), method = proofMethod(challenge.purpose);
      await tx.incrementAttempts(challengeId);
      // Return a denial normally so the failed attempt is committed; throwing here would roll it back.
      if (!await (method === 'email' ? tx.consumeEmailCode(challenge, code) : tx.consumeFinancialTotp(actorId, code, now))) return null;
      // The proof's own time starts now, when the code was accepted, not when it was sent.
      const proof: FinancialProof = { version: 2, keyId: this.keyId, purpose: challenge.purpose, method, audience: 'financial-executor',
        environment: challenge.environment, digest, actorId, personId: challenge.personId, nonce: randomUUID(),
        issuedAt: now, expiresAt: now + policy.proofLifetimeMs, signature: '' };
      proof.signature = sign(null, proofMessage(proof), key).toString('base64url');
      await tx.complete(challengeId, proof);
      return proof;
    });
    if (!result) throw new Error('Transaction authorization rejected or expired');
    return result;
  }
}
