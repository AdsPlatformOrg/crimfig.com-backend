jest.mock('pg', () => ({ Pool: jest.fn() }));
jest.mock('http', () => ({ createServer: jest.fn(() => ({ listen: jest.fn(), on: jest.fn() })) }));
jest.mock('@crimfig/shared', () => ({
  FINANCIAL_PRIVATE_ROUTES: jest.requireActual('../../../shared/src/financial-security/private-api').FINANCIAL_PRIVATE_ROUTES,
  trustedWorkloads: jest.requireActual('../../../shared/src/financial-security/private-api').trustedWorkloads,
  FINANCIAL_SECURITY_POLICY: jest.requireActual('../../../shared/src/financial-security/policy.config').FINANCIAL_SECURITY_POLICY,
  PostgresFinancialAuthority: class {}, IndependentWithdrawalExecutor: class {}, IsolatedPaystackAdapter: class {}, FinancialPrivateApi: class {},
  ProviderApprovalGate: class {}, FinancialIncidentOperations: class {},
}));
import { Pool } from 'pg';
import { createServer } from 'http';
import { generateKeyPairSync } from 'crypto';
import { startFinancialAuthority } from '../../../api/billing-api/src/financial-security-main';

describe('PLAN-0052 isolated runtime composition (no listener or database started)', () => {
  const pair = generateKeyPairSync('ed25519');
  const publicKey = pair.publicKey.export({ format: 'pem', type: 'spki' }).toString();
  const privateKey = pair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  const names = ['FINANCIAL_AUTHORITY_DATABASE_URL','FINANCIAL_READ_MODEL_DATABASE_URL','FINANCIAL_AUTH_PUBLIC_KEYS',
    'FINANCIAL_WORKLOAD_PUBLIC_KEYS','FINANCIAL_PROVIDER_ENVIRONMENT','FINANCIAL_PAYSTACK_SECRET_KEY','FINANCIAL_AUTHORITY_SIGNING_KEY_ID','FINANCIAL_AUTHORITY_SIGNING_PRIVATE_KEY'];
  let prior: Record<string, string | undefined>;
  beforeEach(() => {
    prior = Object.fromEntries(names.map(n => [n, process.env[n]]));
    Object.assign(process.env, { FINANCIAL_AUTHORITY_DATABASE_URL: 'postgres://authority:fixture@localhost/authority', FINANCIAL_READ_MODEL_DATABASE_URL: 'postgres://reader:fixture@localhost/billing',
      FINANCIAL_AUTH_PUBLIC_KEYS: JSON.stringify({ auth: publicKey }), FINANCIAL_WORKLOAD_PUBLIC_KEYS: JSON.stringify({ billing: { publicKey, role: 'billing' } }), FINANCIAL_PROVIDER_ENVIRONMENT: 'test', FINANCIAL_AUTHORITY_SIGNING_KEY_ID: 'authority', FINANCIAL_AUTHORITY_SIGNING_PRIVATE_KEY: privateKey });
    delete process.env.FINANCIAL_PAYSTACK_SECRET_KEY; jest.clearAllMocks();
  });
  afterEach(() => { for (const n of names) if (prior[n] === undefined) delete process.env[n]; else process.env[n] = prior[n]; });
  function pools(sourceWrite = false, superuser = false, evidenceWrite = false, computerWait = true, safeSending = true, cardReturns = true, canRead = true) {
    const authority = { query: jest.fn().mockResolvedValueOnce({ rows: [{ rolsuper: superuser, rolcreaterole: false, rolcreatedb: false, rolbypassrls: false }] })
      .mockResolvedValueOnce({ rows: [{ owns_schema: false, owns_tables: false, can_rewrite_evidence: evidenceWrite }] })
      .mockResolvedValueOnce({ rows: computerWait ? [{}] : [] }).mockResolvedValueOnce({ rows: safeSending ? [{ ok: true }] : [] }).mockResolvedValueOnce({ rows: [{ ok: cardReturns }] }), end: jest.fn().mockResolvedValue(undefined) };
    const source = { query: jest.fn().mockResolvedValue({ rows: [{ can_write: sourceWrite, can_read: canRead }] }), end: jest.fn().mockResolvedValue(undefined) };
    (Pool as unknown as jest.Mock).mockImplementationOnce(() => authority).mockImplementationOnce(() => source);
    return { authority, source };
  }
  test('shared authority/source database is rejected before connecting', async () => {
    process.env.FINANCIAL_AUTHORITY_DATABASE_URL = 'postgres://authority:fixture@localhost/billing';
    await expect(startFinancialAuthority()).rejects.toThrow('Separate'); expect(Pool).not.toHaveBeenCalled(); expect(createServer).not.toHaveBeenCalled();
  });
  test.each(['source-write','superuser','evidence-write'])('unsafe %s privileges cannot start a listener', async kind => {
    const s = pools(kind === 'source-write', kind === 'superuser', kind === 'evidence-write');
    await expect(startFinancialAuthority()).rejects.toThrow(); expect(createServer).not.toHaveBeenCalled();
    expect(s.authority.end).toHaveBeenCalledTimes(1); expect(s.source.end).toHaveBeenCalledTimes(1);
  });
  test.each([['computer wait', false, true, true, true], ['safe sending', true, false, true, true], ['card returns', true, true, false, true], ['new tables', true, true, true, false]])('a gateway newer than its database (%s) does not start', async (_change, ...ready) => {
    const s = pools(false, false, false, ...ready as boolean[]);
    await expect(startFinancialAuthority()).rejects.toThrow('approval-computers-setup'); expect(createServer).not.toHaveBeenCalled(); expect(s.authority.end).toHaveBeenCalledTimes(1);
  });
  test('separate restricted pools compose the dormant runtime without any provider call', async () => {
    pools(); const server = await startFinancialAuthority(); expect(server.listen).toHaveBeenCalled();
    expect(createServer).toHaveBeenCalledTimes(1);
  });
  test.each(['/internal/v1/provider/request', '/internal/v1/provider/webhook', '/internal/v1/provider/observe', '/internal/v1/withdrawals/ready', '/internal/v1/withdrawals/challenge-batch', '/internal/v1/incidents/act', '/internal/v1/card-returns/send'])('private route %s reaches authenticated API handling', async path => {
    pools(); await startFinancialAuthority();
    const handler = (createServer as jest.Mock).mock.calls[0][0];
    const response: any = { setHeader: jest.fn(), writeHead: jest.fn().mockReturnThis(), end: jest.fn() };
    const request = { method: 'POST', url: path, async *[Symbol.asyncIterator]() { yield Buffer.from('{}'); } };
    await handler(request, response);
    // Missing workload signatures are rejected by API handling, never hidden behind a route 404.
    expect(response.writeHead).toHaveBeenCalledWith(403);
  });
  test.each(['/internal/v1/provider/arbitrary', '/internal/v1/withdrawals/review', '/internal/v1/withdrawals/authorize'])('unknown or removed route %s stays closed', async path => {
    pools(); await startFinancialAuthority();
    const handler = (createServer as jest.Mock).mock.calls[0][0];
    const response: any = { setHeader: jest.fn(), writeHead: jest.fn().mockReturnThis(), end: jest.fn() };
    await handler({ method: 'POST', url: path }, response);
    expect(response.writeHead).toHaveBeenCalledWith(404);
  });
  test('health route returns service identity without operational secrets', async () => {
    pools(); await startFinancialAuthority();
    const handler = (createServer as jest.Mock).mock.calls[0][0];
    const response: any = { setHeader: jest.fn(), writeHead: jest.fn().mockReturnThis(), end: jest.fn() };
    await handler({ method: 'GET', url: '/api/v1/health' }, response);
    expect(response.writeHead).toHaveBeenCalledWith(200);
    expect(JSON.parse(response.end.mock.calls[0][0])).toEqual({ status: 'ok', service: 'financial-authority' });
  });
});
