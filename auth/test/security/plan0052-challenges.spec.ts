import { generateKeyPairSync, sign } from 'crypto';
import { ChallengeProposal, proposalMessage, verifyChallengeProposal } from '../../../shared/src/financial-security/challenge-proposal';
import { FINANCIAL_SECURITY_POLICY as policy } from '../../../shared/src/financial-security/policy.config';

describe('PLAN-0052 trusted Auth challenge proposals', () => {
  const now = 1_800_000_000_000;
  const pair = generateKeyPairSync('ed25519');
  const keys = { authority: pair.publicKey.export({ format: 'pem', type: 'spki' }).toString() };
  const proposal = (): ChallengeProposal => {
    const p: ChallengeProposal = { version: 2, keyId: 'authority', audience: 'financial-auth', challengeId: '11111111-1111-4111-8111-111111111111',
      actorId: 'owner', personId: 'person-owner', purpose: 'owner_authorization', issuedAt: now, expiresAt: now + 60000, signature: '',
      environment: 'test', policyVersion: policy.version, items: [{ reference: `wd_${'a'.repeat(40)}`, digest: 'd'.repeat(64), ownerId: 'owner', ownerPersonId: 'person-owner', amountUsdCents: 5000, minimumKobo: 490_000, bankName: 'Test Bank', accountEnding: '4567' }] };
    p.signature = sign(null, proposalMessage(p), pair.privateKey).toString('base64url'); return p;
  };
  test.each(['actor', 'amount', 'minimum', 'destination', 'digest', 'expiry', 'purpose', 'environment', 'policy'])('rejects altered %s', field => {
    const p = proposal();
    if (field === 'actor') p.actorId = 'other';
    if (field === 'amount') p.items[0].amountUsdCents++;
    if (field === 'minimum') p.items[0].minimumKobo--;
    if (field === 'digest') p.items[0].digest = 'e'.repeat(64);
    if (field === 'policy') p.policyVersion = 'other';
    if (field === 'destination') p.items[0].accountEnding = '9999';
    if (field === 'expiry') p.expiresAt++;
    if (field === 'purpose') p.purpose = 'independent_review';
    if (field === 'environment') p.environment = 'live';
    expect(verifyChallengeProposal(p, 'owner', keys, now)).toBe(false);
  });
  test('unknown key, stale proposal and wrong session cannot be accepted', () => {
    expect(verifyChallengeProposal(proposal(), 'owner', {}, now)).toBe(false);
    expect(verifyChallengeProposal(proposal(), 'owner', keys, now + 60000)).toBe(false);
    expect(verifyChallengeProposal(proposal(), 'other', keys, now)).toBe(false);
  });
  test('valid server-attested intent can be displayed before confirmation', () => {
    expect(verifyChallengeProposal(proposal(), 'owner', keys, now)).toBe(true);
  });
  const resign = (change: Partial<ChallengeProposal>) => { const p = { ...proposal(), ...change }; p.signature = sign(null, proposalMessage(p), pair.privateKey).toString('base64url'); return p; };
  test('an owner confirms one withdrawal; an admin may never include their own', () => {
    const [item] = proposal().items, others = ['e', 'f'].map(x => ({ ...item, digest: x.repeat(64), ownerId: 'other', ownerPersonId: 'person-other' }));
    expect(verifyChallengeProposal(resign({ items: [item, { ...item, digest: 'e'.repeat(64) }] }), 'owner', keys, now)).toBe(false);
    expect(verifyChallengeProposal(resign({ purpose: 'independent_review', items: others }), 'owner', keys, now)).toBe(true);
    for (const items of [[], [others[0], item], [others[0], { ...others[1], ownerPersonId: 'person-owner' }], [others[0], others[0]]]) expect(verifyChallengeProposal(resign({ purpose: 'independent_review', items }), 'owner', keys, now)).toBe(false);
  });
  test('an emailed code lasts longer than an admin approval, but never longer than its limit', () => {
    expect(verifyChallengeProposal(resign({ expiresAt: now + policy.emailCodeLifetimeMs }), 'owner', keys, now)).toBe(true); expect(verifyChallengeProposal(resign({ expiresAt: now + policy.emailCodeLifetimeMs + 1 }), 'owner', keys, now)).toBe(false);
  });
});
