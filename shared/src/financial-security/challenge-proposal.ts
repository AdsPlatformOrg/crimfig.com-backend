import { createPublicKey, verify } from 'crypto';
import { FinancialProof, withdrawalBatchDigest } from './authorization';
import { FINANCIAL_SECURITY_POLICY as policy } from './policy.config';

/** What the person sees before entering a code. The authority reads and signs it; Billing cannot change it. */
export interface ChallengeItem {
  reference: string; digest: string; ownerId: string; ownerPersonId: string;
  amountUsdCents: number; minimumKobo: number; bankName: string; accountEnding: string;
}
export interface ChallengeProposal {
  version: 2; keyId: string; audience: 'financial-auth'; challengeId: string;
  actorId: string; personId: string; purpose: FinancialProof['purpose']; environment: 'test' | 'live'; policyVersion: string;
  items: ChallengeItem[]; issuedAt: number; expiresAt: number; signature: string;
}
export function proposalMessage(p: Omit<ChallengeProposal, 'signature'>): Buffer {
  return Buffer.from(JSON.stringify(['financial-challenge-v2', p.version, p.keyId, p.audience, p.challengeId,
    p.actorId, p.personId, p.purpose, p.environment, p.policyVersion,
    p.items.map(i => [i.reference, i.digest, i.ownerId, i.ownerPersonId, i.amountUsdCents, i.minimumKobo, i.bankName, i.accountEnding]), p.issuedAt, p.expiresAt]));
}
/** An owner confirms one withdrawal. An admin's code covers the whole selection. */
export function proposalDigest(p: Pick<ChallengeProposal, 'purpose' | 'environment' | 'items'>): string {
  if (p.purpose === 'independent_review') return withdrawalBatchDigest(p.environment, p.items.map(item => item.digest));
  if (p.items.length !== 1) throw new Error('One withdrawal required');
  return p.items[0].digest;
}
export const challengeLifetime = (purpose: FinancialProof['purpose']) =>
  purpose === 'owner_authorization' ? policy.emailCodeLifetimeMs : policy.proofLifetimeMs;
/** Only the independently configured authority keyring can attest a proposed transaction. */
export function verifyChallengeProposal(p: ChallengeProposal, actorId: string, keys: Readonly<Record<string, string>>, now: number): boolean {
  try {
    if (p.version !== 2 || p.audience !== 'financial-auth' || p.actorId !== actorId
      || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(p.challengeId)
      || typeof p.personId !== 'string' || !p.personId || p.personId.length > 256
      || !['owner_authorization', 'independent_review'].includes(p.purpose) || !['test', 'live'].includes(p.environment)
      || !Number.isSafeInteger(now) || !Number.isSafeInteger(p.issuedAt) || !Number.isSafeInteger(p.expiresAt)
      || p.issuedAt > now || p.expiresAt <= now || p.expiresAt <= p.issuedAt
      || p.expiresAt - p.issuedAt > challengeLifetime(p.purpose)
      || p.policyVersion !== policy.version || !Object.prototype.hasOwnProperty.call(keys, p.keyId)
      || !/^[A-Za-z0-9_-]{86}$/.test(p.signature) || !Array.isArray(p.items) || !p.items.length) return false;
    for (const item of p.items) {
      if (!/^wd_[a-f0-9]{40}$/.test(item.reference) || !/^[a-f0-9]{64}$/.test(item.digest) || !/^[A-Za-z0-9]{1,4}$/.test(item.accountEnding)
        || typeof item.bankName !== 'string' || !item.bankName || ![item.amountUsdCents, item.minimumKobo].every(n => Number.isSafeInteger(n) && n > 0)) return false;
      const own = p.actorId === item.ownerId, samePerson = p.personId === item.ownerPersonId;
      if (p.purpose === 'owner_authorization' ? !own || !samePerson : own || samePerson) return false;
    }
    proposalDigest(p);
    const key = createPublicKey(keys[p.keyId]);
    return key.asymmetricKeyType === 'ed25519' && verify(null, proposalMessage(p), key, Buffer.from(p.signature, 'base64url'));
  } catch { return false; }
}
