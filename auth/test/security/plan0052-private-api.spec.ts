import { generateKeyPairSync } from 'crypto';
jest.mock('../../../shared/src/financial-security/policy.config', () => {
  const actual = jest.requireActual('../../../shared/src/financial-security/policy.config');
  return { ...actual, withdrawalReleased: (environment: string) => actual.withdrawalReleased(environment, { ...actual.FINANCIAL_SECURITY_POLICY, executionEnabled: true, releasedEnvironments: ['test'] }) };
});
import { FINANCIAL_PRIVATE_ROUTES, FinancialPrivateApi } from '../../../shared/src/financial-security/private-api';
import { readPrivateResponse, signPrivateRequest } from '../../../shared/src/financial-security/private-transport';
import { FINANCIAL_SECURITY_POLICY as policy } from '../../../shared/src/financial-security/policy.config';
import { withdrawalDigest } from '../../../shared/src/financial-security/authorization';

describe('PLAN-0052 isolated private API', () => {
  const pair = generateKeyPairSync('ed25519');
  const secret = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const publicKey = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  function setup() {
    const binding = { reference: `wd_${'a'.repeat(40)}`, requestId: 'request', ownerId: 'owner', ownerPersonId: 'person', destinationKey: 'bank', destinationVersion: 'v1', recipientCode: 'RCP_1', amountUsdCents: 5000, minimumKobo: 490_000, maximumKobo: 550_000, quoteId: 'quote', environment: 'test' as const, policyVersion: policy.version };
    const payout = { amountKobo: 500_000, feeKobo: 5000, exchangeRateId: 'fx' };
    const store = { consumeWorkloadNonce: jest.fn().mockResolvedValue(undefined), prepare: jest.fn().mockResolvedValue(undefined),
      transaction: jest.fn(async work => work({ load: async () => ({ binding, state: 'pending', reviews: [] }), platformAdmins: async () => new Map() })) };
    const quotes = { binding: jest.fn().mockResolvedValue(binding), payout: jest.fn().mockResolvedValue(payout), linkedPeople: jest.fn().mockResolvedValue([]), reviewDetails: jest.fn(), waiting: jest.fn().mockResolvedValue([]), availability: jest.fn() };
    const executor = { execute: jest.fn().mockResolvedValue({ reference: binding.reference, state: 'held' }) };
    return { binding, payout, store, quotes, executor, api: new FinancialPrivateApi(store as any, quotes as any, executor as any, { billing: { publicKey, role: 'billing' }, auth: { publicKey, role: 'auth' } }, {}, 'authority', secret) };
  }
  test('forged workload cannot query facts, write intents or execute', async () => {
    const s = setup(), path = '/internal/v1/withdrawals/prepare'; const req = signPrivateRequest(path, {}, 'billing', secret); req.body = '{"forged":true}';
    await expect(s.api.handle(path, req)).rejects.toThrow('authentication'); expect(s.store.consumeWorkloadNonce).not.toHaveBeenCalled(); expect(s.quotes.binding).not.toHaveBeenCalled(); expect(s.executor.execute).not.toHaveBeenCalled();
  });
  test('Auth workload cannot execute transfers', async () => {
    const s = setup(), path = '/internal/v1/withdrawals/execute';
    await expect(s.api.handle(path, signPrivateRequest(path, {}, 'auth', secret))).rejects.toThrow('scope'); expect(s.executor.execute).not.toHaveBeenCalled();
  });
  test('replayed workload nonce cannot prepare another intent', async () => {
    const s = setup(), path = '/internal/v1/withdrawals/prepare'; s.store.consumeWorkloadNonce.mockRejectedValue(new Error('duplicate nonce'));
    await expect(s.api.handle(path, signPrivateRequest(path, {}, 'billing', secret))).rejects.toThrow(); expect(s.store.prepare).not.toHaveBeenCalled();
  });
  const execute = (s: ReturnType<typeof setup>, change: object = {}) => {
    const path = '/internal/v1/withdrawals/execute', req = signPrivateRequest(path, { reference: s.binding.reference, userId: 'owner', digest: withdrawalDigest(s.binding), attempt: 1, ...change }, 'billing', secret);
    return s.api.handle(path, req).then(response => readPrivateResponse(response, req, { authority: publicKey }));
  };
  test('a missing reservation or an approver linked to the owner prevents execution despite valid transport', async () => {
    const s = setup(); s.quotes.payout.mockResolvedValue(null); expect(await execute(s)).toMatchObject({ state: 'held', reason: 'reservation_mismatch' });
    s.quotes.payout.mockResolvedValue(s.payout); s.quotes.linkedPeople.mockResolvedValue(['reviewer']); expect(await execute(s)).toMatchObject({ state: 'held', reason: 'reviewer_linked_to_owner' });
    expect(s.executor.execute).not.toHaveBeenCalled();
  });
  test('execution uses the amount the gateway worked out, never one from Billing', async () => {
    const s = setup(); await execute(s, { amountKobo: 1, payout: { amountKobo: 1 } }); expect(s.executor.execute).toHaveBeenCalledWith(s.binding.reference, s.payout, 1);
    for (const change of [{ digest: 'a'.repeat(64) }, { userId: 'other' }]) await expect(execute(s, change)).rejects.toThrow('mismatch'); expect(s.executor.execute).toHaveBeenCalledTimes(1);
  });
  test('only an active admin can see or approve requests', async () => {
    const s = setup(); for (const [name, role, body] of [['queue', 'billing', {}], ['challenge-batch', 'auth', { items: [{ reference: s.binding.reference, digest: 'a'.repeat(64) }] }], ['approve', 'billing', { covered: [], items: [{ reference: s.binding.reference }] }]] as const) {
      const path = `/internal/v1/withdrawals/${name}`; await expect(s.api.handle(path, signPrivateRequest(path, { userId: 'owner', ...body }, role, secret))).rejects.toThrow(/Reviewer|identity/);
    }
    expect(Object.values(FINANCIAL_PRIVATE_ROUTES).flat()).toHaveLength(new Set(Object.values(FINANCIAL_PRIVATE_ROUTES).flat()).size);
  });
  test('prepare derives the binding from the independent read source and signs its response', async () => {
    const s = setup(), path = '/internal/v1/withdrawals/prepare', req = signPrivateRequest(path, { userId: 'owner' }, 'billing', secret);
    const response = await s.api.handle(path, req);
    expect(s.store.prepare).toHaveBeenCalledWith(s.binding);
    expect(readPrivateResponse(response, req, { authority: publicKey })).toMatchObject({ reference: s.binding.reference, state: 'awaiting_authorization' });
    expect(s.executor.execute).not.toHaveBeenCalled();
  });
});
