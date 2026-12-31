import 'reflect-metadata';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Controller, Get, INestApplication, Logger } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Test } from '@nestjs/testing';
import { isLocalDatabase, localOnlyLock } from '../../../shared/src/config/local-only';
import { DashboardAuthModule } from '../../../shared/src/security/access-token.guard';
import { configureAdsApi } from '../../../api/ads-api/src/contracts/api-configuration';
import { localFeatureModules } from '../../../api/ads-api/src/local-features';
import { DATABASE_TOKEN } from '../../../api/ads-api/src/modules/database/database.module';
import { AdsAccessGuard } from '../../../api/ads-api/src/modules/security/ads-access.guard';
import { AdsStaffGrants } from '../../../api/ads-api/src/modules/security/ads-staff-grants';
import { grantFixture } from './platform-grant-fixture';

const root = resolve(__dirname, '../../..');
const local = { NODE_ENV: 'development', LOCAL_PARTNER_LINKS: 'true', DATABASE_URL: 'postgresql://u:p@localhost:5432/crimfig' };
const remote = 'postgresql://u:p@postgres.railway.internal:5432/railway';
type Env = Record<string, string | undefined>;

/** Each one has the switch turned on, as if someone set it by mistake. */
const locked: [string, Env][] = [
  ['production', { ...local, NODE_ENV: 'production', RAILWAY_ENVIRONMENT_NAME: 'production', DATABASE_URL: remote }],
  ['staging', { ...local, NODE_ENV: 'production', RAILWAY_ENVIRONMENT_NAME: 'staging', APP_ENV: 'staging', DATABASE_URL: remote }],
  ['Railway pretending to be development', { ...local, RAILWAY_PROJECT_ID: 'x', DATABASE_URL: remote }],
  ['Railway pretending to be development with a local database', { ...local, RAILWAY_SERVICE_ID: '' }],
  ['an optimized build', { ...local, NODE_ENV: 'production' }],
  ['NODE_ENV staging', { ...local, NODE_ENV: 'staging' }],
  ['no NODE_ENV', { ...local, NODE_ENV: undefined }],
  ['APP_ENV staging', { ...local, APP_ENV: ' Staging ' }],
  ['a remote database', { ...local, DATABASE_URL: remote }],
  ['no database setting', { ...local, DATABASE_URL: undefined }],
  ['switch missing', { ...local, LOCAL_PARTNER_LINKS: undefined }],
  ['switch set to something else', { ...local, LOCAL_PARTNER_LINKS: '1' }],
];

@Controller('existing')
class ExistingController { @Get() read() { return { ok: true }; } }

/** Shares the database with every feature, as the real server's database module does. */
class SharedDatabase {}

describe('PLAN-0217 local-only lock', () => {
  beforeAll(() => { jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined); });
  afterAll(() => jest.restoreAllMocks());

  it.each(locked)('stays locked: %s', (_name, env) => {
    expect(localOnlyLock('LOCAL_PARTNER_LINKS', env)).toEqual(expect.any(String));
    expect(localFeatureModules(env)).toEqual([]);
  });

  it('opens only on this computer with the switch on', () => {
    expect(localOnlyLock('LOCAL_PARTNER_LINKS', local)).toBeNull();
    expect(localFeatureModules(local).map(item => item.name)).toEqual(['PartnerLinksModule']);
  });

  it.each([
    ['postgresql://u:p@localhost:5432/db?host=db.example.com', false],
    ['postgresql://u:p@localhost.example.com/db', false],
    ['postgresql://localhost@db.example.com/db', false],
    ['not an address', false],
    ['postgres://u:p@127.0.0.1/db', true],
    ['postgres://u:p@[::1]/db', true],
  ])('database address %s is local: %s', (DATABASE_URL, expected) => {
    expect(isLocalDatabase({ DATABASE_URL })).toBe(expected);
  });

  describe('over HTTP', () => {
    const secret = 'test-only-local-only-secret', id = 'e68f2fac-09d2-481b-85b2-896300cd169e';
    const jwt = new JwtService({ secret });
    const auth = { Authorization: `Bearer ${jwt.sign({ sub: id, email: 'a@example.test', type: 'access' }, { expiresIn: '5m' })}` };
    const previous = process.env.JWT_ACCESS_SECRET;
    let app: INestApplication | undefined;
    beforeAll(() => { process.env.JWT_ACCESS_SECRET = secret; });
    afterAll(() => { if (previous === undefined) delete process.env.JWT_ACCESS_SECRET; else process.env.JWT_ACCESS_SECRET = previous; });
    afterEach(async () => { await app?.close(); app = undefined; });

    async function start(env: Env, roles: string[] = []) {
      const database = { ...grantFixture({ [id]: roles }), query: { users: { findFirst: async () => ({ id, email: 'a@example.test', status: 'ACTIVE' }) } } };
      const module = await Test.createTestingModule({
        imports: [
          { module: SharedDatabase, global: true, providers: [{ provide: DATABASE_TOKEN, useValue: database }], exports: [DATABASE_TOKEN] },
          DashboardAuthModule, ...localFeatureModules(env),
        ],
        controllers: [ExistingController],
        providers: [AdsStaffGrants, { provide: ConfigService, useValue: { get: () => undefined } }, { provide: APP_GUARD, useClass: AdsAccessGuard }],
      }).compile();
      app = module.createNestApplication({ logger: false });
      configureAdsApi(app);
      await app.listen(0, '127.0.0.1');
      const base = await app.getUrl();
      return async (path: string, init?: RequestInit) => (await fetch(base + path, init)).status;
    }

    /** Every address the feature has, read from the feature itself, so a new one is checked without being listed here. */
    let routes: string[] = [];
    beforeAll(async () => {
      await start(local);
      routes = Object.keys(SwaggerModule.createDocument(app!, new DocumentBuilder().build()).paths).filter(path => path !== '/api/v1/existing');
      expect(routes).toContain('/api/v1/partner-links/open/{code}');
      expect(routes.every(path => path.startsWith('/api/v1/partner-links/'))).toBe(true);
      await app!.close(); app = undefined;
    });

    it.each(locked.slice(0, 3))('answers 404 to visitors, members and admins: %s', async (_name, env) => {
      for (const roles of [[], ['ads_reviewer']]) {
        const status = await start(env, roles);
        const paths = ['/api/v1/partner-links', '/api/v1/placements', ...routes.map(path => path.replace(/\{\w+\}/g, id))];
        for (const path of paths) {
          expect(await status(path)).toBe(404);
          for (const method of ['GET', 'POST', 'PUT']) expect(await status(path, { method, headers: auth })).toBe(404);
        }
        expect(await status('/api/v1/existing')).toBe(401);
        expect(await status('/api/v1/existing', { headers: auth })).toBe(200);
        const docs = SwaggerModule.createDocument(app!, new DocumentBuilder().build());
        expect(JSON.stringify(docs)).not.toMatch(/partner/i);
        await app!.close(); app = undefined;
      }
    });

    it('works locally for signed-in people', async () => {
      const status = await start(local);
      expect(await status('/api/v1/partner-links/status')).toBe(401);
      expect(await status('/api/v1/partner-links/status', { headers: auth })).toBe(200);
    });
  });

  it('the real server has no old share link routes and loads the feature only through the lock', () => {
    const files = readdirSync(join(root, 'api'), { recursive: true, encoding: 'utf8' })
      .map(file => file.replaceAll('\\', '/'))
      .filter(file => file.endsWith('.ts') && !/(^|\/)(node_modules|dist)\//.test(file));
    const outside = files.filter(file => !file.includes('/local-only/'));
    expect(outside.length).toBeGreaterThan(100);
    expect(outside.filter(file => readFileSync(join(root, 'api', file), 'utf8').includes('/local-only/'))).toEqual(['ads-api/src/local-features.ts']);
    expect(outside.filter(file => /@Controller\(\s*['"](placements|partner-links)/.test(readFileSync(join(root, 'api', file), 'utf8')))).toEqual([]);
    expect(readFileSync(join(root, 'api/ads-api/src/app.module.ts'), 'utf8')).toContain('...localFeatureModules(),');
  });

  it('keeps the feature out of the contract, the migrations and the release image', () => {
    expect(readFileSync(join(root, 'contracts/openapi/ads-v1.json'), 'utf8')).not.toMatch(/partner-links/i);
    for (const folder of ['database/migrations', 'database/schema'])
      for (const file of readdirSync(join(root, folder), { recursive: true, encoding: 'utf8' }).filter(name => /\.(sql|ts|json)$/.test(name)))
        expect(readFileSync(join(root, folder, file), 'utf8')).not.toMatch(/partner_links?|local-only/i);
    expect(readFileSync(join(root, '.dockerignore'), 'utf8').split(/\r?\n/)).toContain('**/local-only');
    expect(readFileSync(join(root, 'Dockerfile'), 'utf8')).toContain('RUN node scripts/no-local-only.cjs');
  });

  it('starts no job, sends no email and moves no money', () => {
    const folder = join(root, 'api/ads-api/src/local-only');
    const files = readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(1);
    for (const file of files) expect(readFileSync(join(folder, file), 'utf8'))
      .not.toMatch(/setInterval|setTimeout|@Cron|onModuleInit|onApplicationBootstrap|sendEmail|brevo|wallet|escrow|modules\/billing\/(?!billing\.constants')|fetch\(/i);
  });

  it('the release image check finds hidden folders, compiled or not', () => {
    const { findLocalOnly } = require('../../../scripts/no-local-only.cjs');
    const folder = mkdtempSync(join(tmpdir(), 'local-only-'));
    try {
      mkdirSync(join(folder, 'api/src/modules'), { recursive: true });
      expect(findLocalOnly(folder)).toEqual([]);
      mkdirSync(join(folder, 'api/dist/src/local-only/x'), { recursive: true });
      expect(findLocalOnly(folder)).toHaveLength(1);
    } finally { rmSync(folder, { recursive: true, force: true }); }
  });
});
