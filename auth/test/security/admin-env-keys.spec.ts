import { APP_GUARD } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { INestApplication, VersioningType } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DashboardAuthModule } from '../../../shared/src/security/access-token.guard';
import { AdsAccessGuard } from '../../../api/ads-api/src/modules/security/ads-access.guard';
import { AdsStaffGrants } from '../../../api/ads-api/src/modules/security/ads-staff-grants';
import { DATABASE_TOKEN } from '../../../api/ads-api/src/modules/database/database.module';
import { AdminEnvKeysController } from '../../../api/ads-api/src/modules/ecosystem/admin-env-keys.controller';
import { AdminEnvKeysService } from '../../../api/ads-api/src/modules/ecosystem/admin-env-keys.service';
import { AdminEnvKeysController as BillingEnvKeysController } from '../../../api/billing-api/src/modules/ecosystem/admin-env-keys.controller';
import { grantFixture } from './platform-grant-fixture';

const uid = (n: number) => `aaaaaaaa-0000-4000-8000-00000000000${n}`;
const [ada, ben, gone, stranger, support] = [1, 2, 3, 4, 5].map(uid);
const users = [
  { id: ada, email: 'ada@example.test', status: 'ACTIVE' }, { id: ben, email: 'ben@example.test', status: 'ACTIVE' },
  { id: gone, email: 'gone@example.test', status: 'ACTIVE' }, { id: support, email: 'support@example.test', status: 'ACTIVE' },
];
const internalKey = 'test-only-internal-key', jwtSecret = 'test-only-env-keys-secret', unrelated = 'test-only-unrelated-value';
const env: Record<string, string> = {
  JWT_ACCESS_SECRET: jwtSecret, INTERNAL_ECOSYSTEM_KEY: internalKey, PAYSTACK_SECRET_KEY: unrelated,
  BILLING_SETTLEMENT_OPERATOR_IDS: JSON.stringify([ada.toUpperCase(), ben, ada]),
  BILLING_REFUND_OPERATOR_IDS: '[]', BILLING_REWARDS_WORKER_OPERATOR_ID: gone,
  ADS_CFIG_FINALIZER_ACTOR_ID: support, ADS_CPC_PROCESSOR_ACTOR: stranger,
};

describe('Admins on env keys', () => {
  const previous = { ...process.env }, jwt = new JwtService({ secret: jwtSecret });
  const realFetch = global.fetch;
  let app: INestApplication, base: string;
  const roles: Record<string, string[]> = { [ada]: ['super_admin'], [ben]: ['billing_admin'], [support]: ['ads_support'] };
  const database = { ...grantFixture(roles),
    select: () => ({ from: () => ({ where: async () => users }) }),
    query: { users: { findFirst: jest.fn(async () => users.find(user => user.id === current)) } } };
  let current = ada;
  const read = async (actor?: string) => {
    if (actor) current = actor;
    return realFetch(`${base}/api/v1/admin/env-keys`, { headers: actor ? { Authorization: `Bearer ${jwt.sign({ sub: actor, email: 'test@example.test', type: 'access' }, { expiresIn: '5m' })}` } : {} });
  };
  const byKey = async () => Object.fromEntries((await (await read(ada)).json() as any).data.map((item: any) => [item.key, item]));

  beforeAll(async () => {
    Object.assign(process.env, env);
    const module = await Test.createTestingModule({
      imports: [DashboardAuthModule], controllers: [AdminEnvKeysController],
      providers: [AdminEnvKeysService, AdsStaffGrants, { provide: DATABASE_TOKEN, useValue: database },
        { provide: ConfigService, useValue: { get: (key: string) => process.env[key] } }, { provide: APP_GUARD, useClass: AdsAccessGuard }],
    }).compile();
    app = module.createNestApplication({ logger: false });
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' }); app.setGlobalPrefix('api');
    await app.listen(0, '127.0.0.1'); base = await app.getUrl();
  });
  // Ads talks to the real Billing controller, without a network.
  beforeEach(() => {
    Object.assign(process.env, env);
    jest.spyOn(global, 'fetch').mockImplementation(async (_url, init: any) =>
      new Response(JSON.stringify(new BillingEnvKeysController().read(init.headers['x-internal-key']))));
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => { await app?.close(); process.env = previous; });

  it('refuses visitors and staff who are not Platform Admins, without asking Billing', async () => {
    expect((await read()).status).toBe(401);
    for (const actor of [ben, support, gone]) expect((await read(actor)).status).toBe(403);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('Billing refuses a missing or wrong internal key and returns only its three keys', () => {
    const billing = new BillingEnvKeysController();
    for (const key of [undefined, '', 'wrong', 'x'.repeat(internalKey.length)]) expect(() => billing.read(key as any)).toThrow('Internal authorization required');
    expect(Object.keys(billing.read(internalKey).data)).toEqual(['BILLING_SETTLEMENT_OPERATOR_IDS', 'BILLING_REFUND_OPERATOR_IDS', 'BILLING_REWARDS_WORKER_OPERATOR_ID']);
    delete process.env.INTERNAL_ECOSYSTEM_KEY;
    expect(() => billing.read('')).toThrow('Internal authorization required');
  });

  it('shows several admins once each, an empty key, a former admin and an unknown entry', async () => {
    const keys = await byKey();
    expect(Object.keys(keys)).toHaveLength(5);
    expect(keys.BILLING_SETTLEMENT_OPERATOR_IDS).toMatchObject({ available: true, minimum: 2, unknown: 0,
      admins: [{ email: 'ada@example.test', active: true }, { email: 'ben@example.test', active: true }] });
    expect(keys.BILLING_REFUND_OPERATOR_IDS).toMatchObject({ available: true, minimum: 2, admins: [], unknown: 0 });
    expect(keys.BILLING_REWARDS_WORKER_OPERATOR_ID).toMatchObject({ admins: [{ email: 'gone@example.test', active: false }] });
    // Staff, but not with a role that may finalize rewards.
    expect(keys.ADS_CFIG_FINALIZER_ACTOR_ID).toMatchObject({ admins: [{ email: 'support@example.test', active: false }] });
    expect(keys.ADS_CPC_PROCESSOR_ACTOR).toMatchObject({ minimum: 0, admins: [], unknown: 1 });
  });

  it('never returns account IDs, bad entries or any other env value', async () => {
    process.env.ADS_CPC_PROCESSOR_ACTOR = unrelated;
    const response = await read(ada), text = await response.text();
    expect(response.headers.get('cache-control')).toContain('no-store');
    for (const value of [ada, ben, gone, support, unrelated, internalKey, jwtSecret]) expect(text.toLowerCase()).not.toContain(value);
    expect(JSON.parse(text).data.find((item: any) => item.key === 'ADS_CPC_PROCESSOR_ACTOR')).toMatchObject({ admins: [], unknown: 1 });
  });

  it.each([
    ['is down', async () => { throw new Error('connect refused'); }],
    ['refuses', async () => new Response('{}', { status: 401 })],
    ['answers without its keys', async () => new Response(JSON.stringify({ status: 'success', data: {} }))],
  ])('says Billing is not available when it %s, and still shows the Ads keys', async (_name, answer) => {
    jest.spyOn(global, 'fetch').mockImplementation(answer as any);
    const keys = await byKey();
    for (const key of Object.keys(keys).filter(key => key.startsWith('BILLING_'))) expect(keys[key]).toMatchObject({ available: false, admins: [], unknown: 0 });
    expect(keys.ADS_CFIG_FINALIZER_ACTOR_ID).toMatchObject({ available: true, admins: [{ email: 'support@example.test' }] });
  });
});
