import 'reflect-metadata';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Controller, Get, INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '@crimfig/database/schema';

const mockStagingId = 'made-up-staging-id';
const mockHash = createHash('sha256').update(mockStagingId).digest('hex');
/** The real rules, with a made-up staging ID in place of the real one. */
jest.mock('@crimfig/shared', () => {
  const real = jest.requireActual('@crimfig/shared');
  return new Proxy(real, { get: (target, key) =>
    key === 'isStagingEnvironment' ? (env: any = process.env) => target.isStagingEnvironment(env, mockHash)
      : key === 'stagingOnlyLock' ? (name: string, env: any = process.env) => target.stagingOnlyLock(name, env, mockHash)
        : target[key] });
});

import { stagingOnlyLock } from '../../../shared/src/config/staging-only';
import { DashboardAuthModule } from '../../../shared/src/security/access-token.guard';
import { configureAdsApi } from '../../../api/ads-api/src/contracts/api-configuration';
import { stagingFeatureModules } from '../../../api/ads-api/src/local-features';
import { DATABASE_TOKEN } from '../../../api/ads-api/src/modules/database/database.module';
import { PromotersController } from '../../../api/ads-api/src/modules/promoters/promoters.controller';
import { PromotersService } from '../../../api/ads-api/src/modules/promoters/promoters.service';
import { AdsAccessGuard } from '../../../api/ads-api/src/modules/security/ads-access.guard';
import { AdsStaffGrants } from '../../../api/ads-api/src/modules/security/ads-staff-grants';
import { VerificationController } from '../../../api/ads-api/src/modules/verification/verification.controller';
import { grantFixture } from './platform-grant-fixture';

const root = resolve(__dirname, '../../..');
const image = require('../../../scripts/keep-staging-only.cjs');
type Env = Record<string, string | undefined>;
const remote = 'postgresql://u:p@postgres.railway.internal:5432/railway';
const local: Env = { NODE_ENV: 'development', STAGING_MOBILE_ADS: 'true', DATABASE_URL: 'postgresql://u:p@localhost:5432/crimfig' };
const staging: Env = { NODE_ENV: 'production', STAGING_MOBILE_ADS: 'true', DATABASE_URL: remote, APP_ENV: 'staging',
  RAILWAY_ENVIRONMENT_NAME: 'staging', RAILWAY_ENVIRONMENT_ID: mockStagingId };
const production: Env = { ...staging, APP_ENV: 'production', RAILWAY_ENVIRONMENT_NAME: 'production', RAILWAY_ENVIRONMENT_ID: 'another-id' };

/** Each one has the switch on, as if someone set it by mistake, unless the switch is what is wrong. */
const locked: [string, Env][] = [
  ['production', production],
  ['production without APP_ENV', { ...production, APP_ENV: undefined }],
  ['production named staging by mistake', { ...production, APP_ENV: undefined, RAILWAY_ENVIRONMENT_NAME: 'staging' }],
  ['production calling itself development', { ...production, NODE_ENV: 'development', APP_ENV: undefined }],
  ['staging with APP_ENV production', { ...staging, APP_ENV: ' Production ' }],
  ['staging with an unknown APP_ENV', { ...staging, APP_ENV: 'preview' }],
  ['staging without its ID', { ...staging, RAILWAY_ENVIRONMENT_ID: undefined }],
  ['staging with another ID', { ...staging, RAILWAY_ENVIRONMENT_ID: 'x' }],
  ['staging without its name', { ...staging, RAILWAY_ENVIRONMENT_NAME: undefined }],
  ['staging with another name', { ...staging, RAILWAY_ENVIRONMENT_NAME: 'Staging' }],
  ['staging with the switch off', { ...staging, STAGING_MOBILE_ADS: undefined }],
  ['staging with an unclear switch', { ...staging, STAGING_MOBILE_ADS: '1' }],
  ['a computer using a remote database', { ...local, DATABASE_URL: remote }],
  ['a computer with the switch off', { ...local, STAGING_MOBILE_ADS: undefined }],
  ['nothing set', {}],
];

class SharedDatabase {}
@Controller('existing') class ExistingController { @Get() read() { return { status: 'success' }; } }

describe('PLAN-0221 mobile ads lock', () => {
  it.each(locked)('stays locked: %s', (_name, env) => {
    expect(stagingOnlyLock('STAGING_MOBILE_ADS', env, mockHash)).toEqual(expect.any(String));
    expect(stagingFeatureModules(env)).toEqual([]);
  });
  it.each([['this computer', local], ['staging', staging]])('may load on %s', (_name, env) => {
    expect(stagingFeatureModules(env).map(item => item.name)).toEqual(['MobileAdsModule']);
  });
  it('does not accept the made-up staging ID in real use', () => {
    expect(stagingOnlyLock('STAGING_MOBILE_ADS', staging)).toEqual(expect.any(String));
  });

  it('the release image deletes the code unless it is built for staging', () => {
    const folder = mkdtempSync(join(tmpdir(), 'staging-only-')), code = join(folder, 'api/src/staging-only/mobile-ads');
    try {
      for (const env of [{}, production, { ...staging, RAILWAY_ENVIRONMENT_ID: 'x' }, { ...staging, RAILWAY_ENVIRONMENT_NAME: undefined }]) {
        mkdirSync(code, { recursive: true });
        expect(image.keepStagingOnly(folder, env, mockHash)).toBe('removed');
        expect(existsSync(join(folder, 'api/src/staging-only'))).toBe(false);
      }
      mkdirSync(code, { recursive: true });
      expect(image.keepStagingOnly(folder, staging, mockHash)).toBe('kept');
      expect(existsSync(code)).toBe(true);
    } finally { rmSync(folder, { recursive: true, force: true }); }
    expect(readFileSync(join(root, 'shared/src/config/staging-only.ts'), 'utf8')).toContain(image.STAGING_ID_SHA256);
    const docker = readFileSync(join(root, 'Dockerfile'), 'utf8');
    expect(docker.indexOf('COPY api/ads-api ./api/ads-api')).toBeLessThan(docker.indexOf('RUN node scripts/keep-staging-only.cjs'));
    expect(docker.indexOf('RUN node scripts/keep-staging-only.cjs')).toBeLessThan(docker.indexOf('RUN pnpm --filter @crimfig/shared build'));
  });

  it('is loaded only through the lock, and is absent from the contract and migrations', () => {
    const files = readdirSync(join(root, 'api'), { recursive: true, encoding: 'utf8' }).map(file => file.replaceAll('\\', '/'))
      .filter(file => file.endsWith('.ts') && !/(^|\/)(node_modules|dist|staging-only)\//.test(file));
    expect(files.length).toBeGreaterThan(100);
    expect(files.filter(file => readFileSync(join(root, 'api', file), 'utf8').includes('/staging-only/'))).toEqual(['ads-api/src/local-features.ts']);
    expect(readFileSync(join(root, 'api/ads-api/src/app.module.ts'), 'utf8')).toContain('...stagingFeatureModules(),');
    expect(readFileSync(join(root, 'contracts/openapi/ads-v1.json'), 'utf8')).not.toMatch(/mobile-ads/i);
    for (const folder of ['database/migrations', 'database/schema'])
      for (const file of readdirSync(join(root, folder), { recursive: true, encoding: 'utf8' }).filter(name => /\.(sql|ts|json)$/.test(name)))
        expect(readFileSync(join(root, folder, file), 'utf8')).not.toMatch(/mobile_ads_staging|staging-only/i);
  });
});

const url = process.env.PLAN0221_PG_URL;
const secret = 'test-only-mobile-ads-secret', member = randomUUID(), jwt = new JwtService({ secret });
const bearer = (id: string) => ({ Authorization: `Bearer ${jwt.sign({ sub: id, email: 'a@example.test', type: 'access' }, { expiresIn: '5m' })}` });
const before = { ...process.env };
let app: INestApplication | undefined;
afterEach(async () => { await app?.close(); app = undefined; process.env = { ...before }; });

async function start(env: Env, database: any, extra: { controllers?: any[]; providers?: any[] } = {}) {
  process.env = { ...before, RAILWAY_ENVIRONMENT_NAME: undefined, RAILWAY_ENVIRONMENT_ID: undefined, APP_ENV: undefined, ...env, JWT_ACCESS_SECRET: secret } as any;
  for (const key of Object.keys(process.env)) if (process.env[key] === 'undefined') delete process.env[key];
  const module = await Test.createTestingModule({
    imports: [
      { module: SharedDatabase, global: true, providers: [{ provide: DATABASE_TOKEN, useFactory: () => database }], exports: [DATABASE_TOKEN] },
      DashboardAuthModule, ...stagingFeatureModules(env),
    ],
    controllers: [ExistingController, ...(extra.controllers ?? [])],
    providers: [AdsStaffGrants, { provide: ConfigService, useValue: { get: () => undefined } }, { provide: APP_GUARD, useClass: AdsAccessGuard }, ...(extra.providers ?? [])],
  }).compile();
  app = module.createNestApplication({ logger: false });
  configureAdsApi(app);
  await app.listen(0, '127.0.0.1');
  const base = await app.getUrl();
  return (path: string, init?: RequestInit) => fetch(base + path, init);
}

describe('PLAN-0221 over HTTP', () => {
  const database = (roles: string[] = []) => ({ ...grantFixture({ [member]: roles }), query: { users: { findFirst: async () => ({ id: member, email: 'a@example.test', status: 'ACTIVE' }) } } });

  it.each(locked.slice(0, 4))('answers 404 to visitors, members and admins: %s', async (_name, env) => {
    for (const roles of [[], ['ads_reviewer']]) {
      const call = await start(env, database(roles));
      for (const path of ['', '/status', '/ad', '/view', '/tap', '/picture'].map(end => '/api/v1/mobile-ads' + end))
        for (const headers of [undefined, bearer(member)]) for (const method of ['GET', 'POST', 'PUT'])
          expect((await call(path, { method, headers })).status).toBe(404);
      expect((await call('/api/v1/existing')).status).toBe(401);
      expect((await call('/api/v1/existing', { headers: bearer(member) })).status).toBe(200);
      await app!.close(); app = undefined;
    }
  }, 30000);

  it('nobody can register an app or mark one verified', async () => {
    const services = { controllers: [PromotersController, VerificationController], providers: [
      { provide: PromotersService, useValue: {} },
      ...Reflect.getMetadata('design:paramtypes', VerificationController).filter((token: any) => token !== PromotersService).map((token: any) => ({ provide: token, useValue: {} })),
    ] };
    const call = await start(production, database(), services);
    const body = JSON.stringify({ appName: 'Made up', bundleId: 'test.example.app', platform: 'android' });
    const headers = { ...bearer(member), 'Content-Type': 'application/json' };
    expect((await call('/api/v1/promoters/apps', { method: 'POST', headers, body })).status).toBe(404);
    expect((await call(`/api/v1/verification/app/${randomUUID()}`, { method: 'POST', headers })).status).toBe(404);
    const paths = Object.keys(SwaggerModule.createDocument(app!, new DocumentBuilder().build()).paths);
    expect(paths).toContain('/api/v1/promoters/apps');
    expect(paths.some(path => path.includes('/verification/app'))).toBe(false);
  });
});

/** Real tables and queries on a temporary local database with made-up accounts. */
(url ? describe : describe.skip)('PLAN-0221 on PostgreSQL', () => {
  const here: Env = { ...local, DATABASE_URL: url };
  const { setup } = require('../../../api/ads-api/src/staging-only/mobile-ads/setup.cjs');
  let pool: Pool, db: any;
  const rows = async (query: string, values: unknown[] = []) => (await pool.query(query, values)).rows;
  const user = async () => {
    const id = randomUUID();
    await pool.query("INSERT INTO users(id, email, status) VALUES ($1, $2, 'ACTIVE')", [id, `${id}@example.test`]);
    return id;
  };
  beforeAll(() => { pool = new Pool({ connectionString: url }); db = drizzle(pool, { schema }); });
  afterAll(() => pool.end());
  beforeEach(() => pool.query('DROP SCHEMA IF EXISTS mobile_ads_staging CASCADE'));

  it('the normal migrations make none of the tables, and setup refuses production', async () => {
    expect(await rows("SELECT 1 FROM information_schema.schemata WHERE schema_name = 'mobile_ads_staging'")).toEqual([]);
    for (const [, env] of locked) await expect(setup({ ...env, ...(env.DATABASE_URL ? { DATABASE_URL: env.DATABASE_URL } : {}) })).rejects.toThrow('Refused');
    expect(await rows("SELECT 1 FROM information_schema.schemata WHERE schema_name = 'mobile_ads_staging'")).toEqual([]);
  });

  it('setup works twice and never changes the mark of another environment', async () => {
    expect(await setup(here)).toBe('local');
    expect(await setup(here)).toBe('local');
    await pool.query("UPDATE mobile_ads_staging.environment_mark SET kind = 'staging'");
    await expect(setup(here)).rejects.toThrow('another environment');
    expect(await rows('SELECT kind FROM mobile_ads_staging.environment_mark')).toEqual([{ kind: 'staging' }]);
  });

  it('on this computer it opens only after setup, for signed-in people', async () => {
    const id = await user(), call = await start(here, db), status = async (headers?: any) => (await call('/api/v1/mobile-ads/status', { headers })).status;
    expect(await status(bearer(id))).toBe(404);
    await setup(here);
    expect(await status()).toBe(401);
    expect(await status(bearer(id))).toBe(200);
    await pool.query("UPDATE mobile_ads_staging.environment_mark SET kind = 'staging'");
    expect(await status(bearer(id))).toBe(404);
  });

  it('on staging it opens only for listed testers', async () => {
    await setup(here);
    const tester = await user(), other = await user(), call = await start(staging, db);
    const status = async (id: string) => (await call('/api/v1/mobile-ads/status', { headers: bearer(id) })).status;
    await pool.query('INSERT INTO mobile_ads_staging.testers(user_id) VALUES ($1)', [tester]);
    expect(await status(tester)).toBe(404); // The database is still marked as local.
    await pool.query("UPDATE mobile_ads_staging.environment_mark SET kind = 'staging'");
    expect(await status(tester)).toBe(200);
    expect(await status(other)).toBe(404);
  });

  it('on staging an app gets a test ad only when its owner is a listed tester', async () => {
    await setup(here);
    await pool.query("UPDATE mobile_ads_staging.environment_mark SET kind = 'staging'");
    const owner = await user(), call = await start({ ...staging, ADS_IMPRESSION_SIGNING_KEY: 'made-up-signing-key-for-tests-only-0221' }, db);
    const slotCode = 'app_0123456789abcdef', packageName = 'test.example.app', signingKeySha256 = 'ab'.repeat(32);
    await pool.query(`WITH a AS (INSERT INTO mobile_ads_staging.apps(owner_user_id, name, package_name, signing_key_sha256) VALUES ($1, 'Made up', $2, $3) RETURNING id)
      INSERT INTO mobile_ads_staging.slots(app_id, code, name) SELECT id, $4, 'Bottom' FROM a`, [owner, packageName, signingKeySha256, slotCode]);
    const ask = async () => (await (await call('/api/v1/mobile-ads/ad', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slotCode, packageName, signingKeySha256, visitId: randomUUID(), kitVersion: '0.1.0' }) })).json() as any).data;
    expect(await ask()).toEqual({ ad: null, reason: 'unknown_slot' });
    await pool.query('INSERT INTO mobile_ads_staging.testers(user_id) VALUES ($1)', [owner]);
    expect((await ask()).ad).toMatchObject({ label: 'Test ad' });
  });

  it('opening the Mobile Apps page changes nothing and keeps old records', async () => {
    const service = { controllers: [PromotersController], providers: [{ provide: PromotersService, useFactory: () => new PromotersService(db) }] };
    const call = await start(production, db, service);
    const list = async (id: string) => (await (await call('/api/v1/promoters/apps', { headers: bearer(id) })).json() as any).data;
    const owner = await user(), visitor = await user(), stranger = await user();
    const [promoter] = await rows("INSERT INTO ads_promoters(user_id, type) VALUES ($1, 'WEBSITE') RETURNING id, updated_at", [owner]);
    await pool.query("INSERT INTO ads_promoters(user_id, type) VALUES ($1, 'WEBSITE')", [stranger]);
    await pool.query("INSERT INTO ads_promoter_apps(promoter_id, app_name, bundle_id, platform) VALUES ($1, 'Made up', 'test.example.app', 'android')", [promoter.id]);
    expect(await list(owner)).toEqual([expect.objectContaining({ appName: 'Made up', bundleId: 'test.example.app' })]);
    expect(await list(stranger)).toEqual([]);
    expect(await list(visitor)).toEqual([]);
    expect(await rows('SELECT type, updated_at FROM ads_promoters WHERE user_id = $1', [owner])).toEqual([{ type: 'WEBSITE', updated_at: promoter.updated_at }]);
    expect(await rows('SELECT 1 FROM ads_promoters WHERE user_id = $1', [visitor])).toEqual([]);
  });
});
