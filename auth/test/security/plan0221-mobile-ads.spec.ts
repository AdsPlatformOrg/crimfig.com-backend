import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { configureAdsApi } from '../../../api/ads-api/src/contracts/api-configuration';
import { stagingFeatureModules } from '../../../api/ads-api/src/local-features';
import { DATABASE_TOKEN } from '../../../api/ads-api/src/modules/database/database.module';
import { ImpressionTokenService } from '../../../api/ads-api/src/modules/delivery/impression-token.service';

const folder = resolve(__dirname, '../../../api/ads-api/src/staging-only/mobile-ads');
class SharedDatabase {}

describe('PLAN-0221 test ads have no way to money', () => {
  it('the code uses nothing from website ads or Billing', () => {
    const files = readdirSync(folder).filter(file => /\.(ts|sql)$/.test(file));
    expect(files.length).toBeGreaterThan(3);
    for (const file of files) {
      const code = readFileSync(join(folder, file), 'utf8');
      for (const [, from] of code.matchAll(/from '(\.[^']+)'/g)) expect(from).toMatch(/^\.\/|^\.\.\/\.\.\/modules\/database\/database\.module$/);
      // The only normal table it may mention is users.
      for (const [, table] of code.matchAll(/(?:FROM|JOIN|UPDATE|INTO|REFERENCES)\s+([a-z_]+\.?[a-z_]*)/g)) expect(table).toMatch(/^(mobile_ads_staging\.\w+|public\.users)$/);
    }
  });
});

const url = process.env.PLAN0221_PG_URL;
/** Real tables and addresses on a temporary local database with a made-up app. */
(url ? describe : describe.skip)('PLAN-0221 test ads on PostgreSQL', () => {
  const before = { ...process.env }, key = 'made-up-signing-key-for-tests-only-0221';
  const signingKeySha256 = 'ab'.repeat(32), slotCode = 'app_0123456789abcdef', packageName = 'test.example.app';
  let pool: Pool, app: INestApplication, base: string;
  const rows = async (query: string, values: unknown[] = []) => (await pool.query(query, values)).rows;
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${base}/api/v1/mobile-ads/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, data: (await response.json() as any).data };
  };
  const ask = (visitId: string, changes = {}) => post('ad', { slotCode, packageName, signingKeySha256, visitId, kitVersion: '0.1.0', ...changes });
  const age = (seconds: number) => pool.query('UPDATE mobile_ads_staging.test_ads SET served_at = served_at - make_interval(secs => $1)', [seconds]);
  const seen = { visibleMs: 1000, shownPercent: 50 };
  /** An ad that has been on the screen long enough to count. */
  const shown = async () => {
    const visitId = randomUUID(), { data } = await ask(visitId);
    await age(5);
    return { visitId, token: data.ad.token as string };
  };

  beforeAll(async () => {
    Object.assign(process.env, { STAGING_MOBILE_ADS: 'true', DATABASE_URL: url, NODE_ENV: 'development', ADS_IMPRESSION_SIGNING_KEY: key });
    pool = new Pool({ connectionString: url });
    await pool.query('DROP SCHEMA IF EXISTS mobile_ads_staging CASCADE');
    await require(join(folder, 'setup.cjs')).setup();
    const owner = randomUUID();
    await pool.query("INSERT INTO users(id, email, status) VALUES ($1, $2, 'ACTIVE')", [owner, `${owner}@example.test`]);
    const [saved] = await rows('INSERT INTO mobile_ads_staging.apps(owner_user_id, name, package_name, signing_key_sha256) VALUES ($1, $2, $3, $4) RETURNING id', [owner, 'Made up', packageName, signingKeySha256]);
    await pool.query("INSERT INTO mobile_ads_staging.slots(app_id, code, name) VALUES ($1, $2, 'Bottom')", [saved.id, slotCode]);
    const db = drizzle(pool);
    const module = await Test.createTestingModule({ imports: [
      { module: SharedDatabase, global: true, providers: [{ provide: DATABASE_TOKEN, useFactory: () => db }], exports: [DATABASE_TOKEN] }, ...stagingFeatureModules() ] }).compile();
    app = module.createNestApplication({ logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    configureAdsApi(app);
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
  }, 30000);
  beforeEach(() => pool.query('DELETE FROM mobile_ads_staging.test_ads'));
  afterAll(async () => { await app?.close(); await pool?.end(); process.env = before; });

  it('sends a marked test ad with its picture', async () => {
    const { status, data } = await ask(randomUUID());
    expect(status).toBe(200);
    expect(data.ad).toMatchObject({ label: 'Test ad', width: 320, height: 50, viewRule: seen });
    const picture = await fetch(base + data.ad.picture);
    expect([picture.status, picture.headers.get('content-type')]).toEqual([200, 'image/png']);
  });

  it('sends nothing to a copied code, a changed app, an unknown slot or a paused one', async () => {
    const visit = randomUUID();
    expect((await ask(visit, { packageName: 'test.copied.app' })).data).toEqual({ ad: null, reason: 'wrong_app' });
    expect((await ask(visit, { signingKeySha256: 'cd'.repeat(32) })).data).toEqual({ ad: null, reason: 'wrong_app' });
    expect((await ask(visit, { slotCode: 'app_ffffffffffffffff' })).data).toEqual({ ad: null, reason: 'unknown_slot' });
    for (const table of ['slots', 'apps']) {
      await pool.query(`UPDATE mobile_ads_staging.${table} SET paused = true`);
      expect((await ask(visit)).data).toEqual({ ad: null, reason: 'paused' });
      await pool.query(`UPDATE mobile_ads_staging.${table} SET paused = false`);
    }
    expect(await rows('SELECT 1 FROM mobile_ads_staging.test_ads')).toEqual([]);
  });

  it('refuses an advertising ID, a location or a privacy choice, and saves no address', async () => {
    for (const extra of [{ advertisingId: randomUUID() }, { latitude: 6.5 }, { choice: 'advanced' }]) expect((await ask(randomUUID(), extra)).status).toBe(400);
    const columns = await rows("SELECT column_name FROM information_schema.columns WHERE table_schema = 'mobile_ads_staging' AND table_name = 'test_ads' ORDER BY 1");
    expect(columns.map(row => row.column_name)).toEqual(['id', 'kit_version', 'served_at', 'slot_id', 'tapped_at', 'viewed_at', 'visit_id']);
  });

  it('counts a view once, even when many reports arrive together', async () => {
    const ad = await shown();
    const results = await Promise.all(Array.from({ length: 8 }, () => post('view', { ...ad, ...seen })));
    expect(results.filter(item => item.data.counted)).toHaveLength(1);
    expect(results.filter(item => item.data.reason === 'repeated')).toHaveLength(7);
    expect(results.every(item => item.data.earnsMoney === false)).toBe(true);
  });

  it('does not count a short, small, early, late, borrowed or made-up view', async () => {
    const ad = await shown(), view = async (changes = {}) => (await post('view', { ...ad, ...seen, ...changes })).data.reason;
    expect(await view({ visibleMs: 999 })).toBe('not_seen_long_enough');
    expect(await view({ shownPercent: 49 })).toBe('not_seen_long_enough');
    expect(await view({ visitId: randomUUID() })).toBe('other_visit');
    expect(await view({ token: ad.token.slice(0, -2) + (ad.token.endsWith('AA') ? 'BB' : 'AA') })).toBe('bad_code');
    await age(-5); // Just sent, so one second on screen is impossible.
    expect(await view({ visibleMs: 60000 })).toBe('not_seen_long_enough');
    await age(16 * 60 + 1);
    expect(await view()).toBe('too_late');
    expect(await rows('SELECT 1 FROM mobile_ads_staging.test_ads WHERE viewed_at IS NOT NULL')).toEqual([]);
  });

  it('counts one tap, and only after a counted view', async () => {
    const ad = await shown(), tap = async (changes = {}) => (await post('tap', { ...ad, ...changes })).data;
    expect(await tap()).toMatchObject({ counted: false, reason: 'not_viewed_yet', open: 'https://crimfig.com' });
    await post('view', { ...ad, ...seen });
    expect(await tap({ visitId: randomUUID() })).toMatchObject({ counted: false, reason: 'other_visit', open: null });
    const results = await Promise.all(Array.from({ length: 5 }, () => tap()));
    expect(results.filter(item => item.counted)).toHaveLength(1);
    expect(await tap({ token: 'mtest_made-up' })).toMatchObject({ counted: false, reason: 'bad_code', open: null });
  });

  it('website ad codes and app test codes cannot stand in for each other', async () => {
    const website = new ImpressionTokenService(), id = randomUUID(), ad = await shown();
    const code = website.generateToken({ servedId: id, placementId: id, campaignId: id, creativeId: id, promoterId: id, ipHash: 'unknown' });
    expect(website.verifyToken(code)).not.toBeNull();
    expect((await post('view', { ...ad, ...seen, token: code.slice(0, 100) })).data.reason).toBe('bad_code');
    for (const copy of [ad.token, ad.token.replace('mtest_', 'imp_'), ad.token.replace('mtest_', 'direct_')]) {
      expect(website.verifyToken(copy)).toBeNull();
      expect(website.verifyDirectToken(copy)).toBeNull();
    }
  });

  it('writes to no normal table', async () => {
    const tables = (await rows("SELECT tablename FROM pg_tables WHERE schemaname = 'public'")).map(row => row.tablename as string);
    expect(tables.length).toBeGreaterThan(50);
    const count = async () => (await rows(tables.map(name => `SELECT '${name}' AS name, count(*)::int AS n FROM public."${name}"`).join(' UNION ALL ')));
    const start = await count(), ad = await shown();
    await post('view', { ...ad, ...seen });
    await post('tap', ad);
    expect(await rows('SELECT 1 FROM mobile_ads_staging.test_ads WHERE tapped_at IS NOT NULL')).toHaveLength(1);
    expect(await count()).toEqual(start);
  });
});
