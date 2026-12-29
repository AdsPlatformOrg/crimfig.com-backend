import { generateKeyPairSync } from 'crypto';
import { financialKeyId, FinancialPrivateApi, proofMessage, signPrivateRequest, trustedWorkloads, verifyFinancialProof, verifyPrivateRequest } from '@crimfig/shared';
import { sign } from 'crypto';
const setup = require('../../../scripts/financial-keys-setup.cjs');

const pair = () => { const k = generateKeyPairSync('ed25519'); return { public: k.publicKey.export({ type: 'spki', format: 'pem' }).toString(), private: k.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() }; };
const challenge = '/internal/v1/withdrawals/challenge';

describe('PLAN-0188 one key per service', () => {
  const auth = pair(), billing = pair(), gateway = pair(), id = financialKeyId(auth.private);
  it('gives both halves of a key the same id, and the setup command agrees', () => {
    expect(financialKeyId(auth.public)).toBe(id); expect(setup.keyId(auth.private)).toBe(id);
    expect(id).toMatch(/^key-[a-f0-9]{32}$/); expect(financialKeyId(billing.public)).not.toBe(id);
    const other = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ type: 'spki', format: 'pem' }).toString();
    expect(() => financialKeyId(other)).toThrow('Invalid financial key');
  });
  it('never lets a request signature pass as a proof, or a proof as a request', () => {
    const request = signPrivateRequest(challenge, { a: 1 }, id, auth.private);
    expect(verifyPrivateRequest(request, { [id]: auth.public })).toBe(true);
    const now = Date.now(), proof: any = { version: 2, keyId: id, purpose: 'independent_review', method: 'totp', audience: 'financial-executor', environment: 'test', digest: 'd'.repeat(64), actorId: 'a', personId: 'p', nonce: 'n', issuedAt: now, expiresAt: now + 60_000 };
    const expected = { digest: proof.digest, environment: 'test', purpose: proof.purpose, method: proof.method }, signature = sign(null, proofMessage(proof), auth.private).toString('base64url');
    expect(verifyFinancialProof({ ...proof, signature }, expected, { [id]: auth.public }, now + 1)).toBe(true);
    expect(verifyFinancialProof({ ...proof, signature: request.signature }, expected, { [id]: auth.public }, now + 1)).toBe(false);
    expect(verifyPrivateRequest({ ...request, signature }, { [id]: auth.public })).toBe(false);
  });
  it('gives Auth only the Auth routes, and never changes an entry that is already listed', async () => {
    const map = trustedWorkloads({ [id]: auth.public, live: auth.public }, { live: { publicKey: billing.public, role: 'billing' } });
    expect(map.live).toEqual({ publicKey: billing.public, role: 'billing' }); expect(map[id].role).toBe('auth');
    const api = new FinancialPrivateApi({} as any, {} as any, {} as any, map, {}, 'gateway', gateway.private);
    for (const path of ['/internal/v1/provider/request', '/internal/v1/withdrawals/approve', '/internal/v1/provider/observe'])
      await expect(api.handle(path, signPrivateRequest(path, {}, id, auth.private))).rejects.toThrow('scope');
  });

  const current = () => ({ auth: { BREVO_API_KEY: 'mail', EMAIL_FROM: 'from' } as any, ads: {} as any,
    billing: { FINANCIAL_AUTHORITY_URL: 'https://gateway.invalid', FINANCIAL_AUTHORITY_PUBLIC_KEYS: '{}', BILLING_FINANCIAL_WORKLOAD_PRIVATE_KEY: billing.private },
    gateway: { FINANCIAL_AUTHORITY_SIGNING_PRIVATE_KEY: gateway.private, FINANCIAL_PROVIDER_ENVIRONMENT: 'test', FINANCIAL_AUTH_PUBLIC_KEYS: JSON.stringify({ filler: gateway.public }), FINANCIAL_WORKLOAD_PUBLIC_KEYS: JSON.stringify({ live: { publicKey: billing.public, role: 'billing' } }) } as any });
  it('makes two keys, links the rest, keeps Billing and drops the filler key', () => {
    const now = current(), { changes, missing } = setup.plan(now, 'FINANCIAL-GATEWAY'), value = (name: string) => changes.find((c: any) => c.name === name).value;
    expect(changes.filter((c: any) => c.note === 'new key').map((c: any) => [c.service, c.name])).toEqual([['auth', 'FINANCIAL_AUTH_SIGNING_PRIVATE_KEY'], ['ads', 'BILLING_FINANCIAL_WORKLOAD_PRIVATE_KEY']]);
    expect(changes.some((c: any) => c.service === 'billing' || /KEY_ID$/.test(c.name))).toBe(false);
    expect(value('BREVO_API_KEY')).toBe('${{AUTH-API.BREVO_API_KEY}}');
    const people = JSON.parse(value('FINANCIAL_AUTH_PUBLIC_KEYS')), services = JSON.parse(value('FINANCIAL_WORKLOAD_PUBLIC_KEYS'));
    expect(Object.keys(people)).toEqual([financialKeyId(value('FINANCIAL_AUTH_SIGNING_PRIVATE_KEY'))]);
    expect(services.live).toEqual({ publicKey: billing.public, role: 'billing' });
    expect(services[financialKeyId(value('BILLING_FINANCIAL_WORKLOAD_PRIVATE_KEY'))].role).toBe('evidence');
    expect(JSON.stringify([people, services])).not.toContain('PRIVATE'); expect(missing).toHaveLength(2);
  });
  it('changes nothing the second time, and finishes a run that stopped part way', () => {
    const now: any = current(), first = setup.plan(now, 'FINANCIAL-GATEWAY').changes;
    for (const c of first.slice(0, 2)) now[c.service][c.name] = c.value;
    const rest = setup.plan(now, 'FINANCIAL-GATEWAY').changes; expect(rest.some((c: any) => c.note === 'new key')).toBe(false);
    for (const c of rest) now[c.service][c.name] = c.value;
    expect(setup.plan(now, 'FINANCIAL-GATEWAY').changes).toEqual([]);
  });
  it('refuses a key that two services share', () => {
    const now = current(); now.auth.FINANCIAL_AUTH_SIGNING_PRIVATE_KEY = billing.private; expect(() => setup.plan(now, 'FINANCIAL-GATEWAY')).toThrow('share a key');
  });
});
