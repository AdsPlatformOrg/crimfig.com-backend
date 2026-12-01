import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { AccessTokenGuard } from '@crimfig/shared';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { DATABASE_TOKEN } from '../../../api/ads-api/src/modules/database/database.module';
import { WordPressInstallationsController } from '../../../api/ads-api/src/modules/promoters/wordpress-installations.controller';
import { requireWordPressToken, WordPressInstallationsService } from '../../../api/ads-api/src/modules/promoters/wordpress-installations.service';

test('installation authentication rejects missing and malformed credentials', () => {
  expect(() => requireWordPressToken()).toThrow('credential required');
  expect(() => requireWordPressToken('Bearer a.b.c')).toThrow('credential required');
  expect(requireWordPressToken('Bearer ' + 'a'.repeat(32))).toBe('a'.repeat(32));
});

test('pairing limiter bounds attempts per IP', () => {
  const installations = new WordPressInstallationsService(null!);
  for (let attempt = 0; attempt < 10; attempt++) installations.limitExchange('192.0.2.1');
  expect(() => installations.limitExchange('192.0.2.1')).toThrow('Too many pairing attempts');
  expect(() => installations.limitExchange('192.0.2.2')).not.toThrow();
});

const pgSuite = process.env.PLAN0174_PG_URL ? describe : describe.skip;
pgSuite('WordPress pairing HTTP and PostgreSQL contract', () => {
  const owner = randomUUID();
  const promoter = randomUUID();
  const stranger = randomUUID();
  const website = randomUUID();
  const slotId = randomUUID();
  const jwt = new JwtService({ secret: 'local-wordpress-fixture-secret' });
  const namespace = 'wordpress_fixture_' + randomUUID().replace(/-/g, '');
  let admin: Pool;
  let pool: Pool;
  let app: INestApplication;
  let origin: string;
  const request = (path: string, method = 'GET', token?: string, body?: unknown) =>
    fetch(origin + '/promoters/wordpress/' + path, {
      method,
      headers: {
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  const accessToken = (sub: string) => jwt.sign({ sub, type: 'access', email: 'publisher@example.com' }, { expiresIn: '5m' });
  const ownerToken = () => accessToken(owner);
  const ownerPath = 'websites/' + website;
  const issue = () => request(ownerPath + '/pairing-code', 'POST', ownerToken());

  beforeAll(async () => {
    const url = new URL(process.env.PLAN0174_PG_URL!);
    if (url.hostname !== '127.0.0.1' || url.port !== '25441' || url.pathname !== '/plan0174_test') {
      throw new Error('Only the disposable PLAN-0174 PostgreSQL server is supported');
    }
    admin = new Pool({ connectionString: url.href });
    await admin.query('CREATE SCHEMA ' + namespace);
    pool = new Pool({ connectionString: url.href, options: '-c search_path=' + namespace });
    await pool.query(`
      CREATE TABLE users(id uuid PRIMARY KEY, status text NOT NULL);
      CREATE TABLE ads_promoters(id uuid PRIMARY KEY, user_id uuid UNIQUE REFERENCES users);
      CREATE TABLE ads_promoter_websites(id uuid PRIMARY KEY, promoter_id uuid REFERENCES ads_promoters,
        domain text, verification_token text, verification_status text, policy_status text);
      CREATE TABLE adstation_slots(id uuid PRIMARY KEY, website_id uuid, promoter_id uuid, slot_tag_id text,
        name text, format text, height integer, responsive boolean, slot_type text,
        lifecycle_status text, installation_status text, retired_at timestamptz);
      CREATE TABLE ads_serves(id uuid PRIMARY KEY, website_id uuid, promoter_id uuid, slot_handle text,
        served_at timestamptz, delivery_mode text, inventory_class text);
      CREATE TABLE ads_interactions(serve_id uuid, slot_id uuid, promoter_id uuid, type text, is_valid boolean,
        created_at timestamptz);
    `);
    await pool.query(readFileSync(resolve(__dirname, '../../../database/migrations/0061_wordpress_installations.sql'), 'utf8'));
    await pool.query("INSERT INTO users VALUES ($1, 'ACTIVE'), ($2, 'ACTIVE')", [owner, stranger]);
    await pool.query('INSERT INTO ads_promoters VALUES ($1, $2)', [promoter, owner]);
    await pool.query("INSERT INTO ads_promoter_websites VALUES ($1, $2, 'publisher.example.com', 'html-proof', 'pending', 'unverified')", [website, promoter]);
    await pool.query(`INSERT INTO adstation_slots VALUES
      ($1, $2, $3, 'cf-slot-network-valid', 'Publisher slot', 'general', NULL, true, 'network', 'installation_pending', 'unchecked', NULL),
      ($4, $2, $3, 'cf-slot-network-retired', 'Retired', 'general', NULL, true, 'network', 'disabled', 'unchecked', now())
    `, [slotId, website, promoter, randomUUID()]);
    const fixture = await Test.createTestingModule({
      controllers: [WordPressInstallationsController],
      providers: [
        WordPressInstallationsService,
        { provide: DATABASE_TOKEN, useValue: drizzle(pool) },
        { provide: APP_GUARD, inject: [Reflector], useFactory: (reflector: Reflector) => new AccessTokenGuard(jwt, reflector) },
      ],
    }).compile();
    app = fixture.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }));
    await app.listen(0, '127.0.0.1');
    origin = await app.getUrl();
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    if (admin) {
      await admin.query('DROP SCHEMA ' + namespace + ' CASCADE');
      await admin.end();
    }
  });

  test('rejects unauthenticated, foreign-owner, expired and wrong-domain pairing', async () => {
    expect((await request(ownerPath + '/pairing-code', 'POST')).status).toBe(401);
    expect((await request(ownerPath + '/pairing-code', 'POST', accessToken(stranger))).status).toBe(404);
    expect((await request('connection')).status).toBe(401);
    expect((await request('exchange', 'POST', undefined, { code: 'short', siteUrl: 'https://publisher.example.com' })).status).toBe(400);
    const { data: { code } } = await (await issue()).json() as { data: { code: string } };
    expect((await request('exchange', 'POST', undefined, { code, siteUrl: 'https://wrong.example.com' })).status).toBe(401);
    await pool.query("UPDATE ads_wordpress_installations SET pairing_expires_at = now() - interval '1 second'");
    expect((await request('exchange', 'POST', undefined, { code, siteUrl: 'https://publisher.example.com' })).status).toBe(401);
    expect((await pool.query('SELECT connection_digest FROM ads_wordpress_installations')).rows[0].connection_digest).toBeNull();
  });

  test('consumes one code under concurrency and revokes scoped access', async () => {
    const { data: { code } } = await (await issue()).json() as { data: { code: string } };
    const body = { code, siteUrl: 'https://www.publisher.example.com/' };
    const responses = await Promise.all([request('exchange', 'POST', undefined, body), request('exchange', 'POST', undefined, body)]);
    expect(responses.map(response => response.status).sort()).toEqual([201, 401]);
    const { data } = await responses.find(response => response.ok)!.json() as { data: { connectionToken: string } };
    expect(data).toMatchObject({ websiteId: website, verificationToken: 'html-proof' });
    const stored = (await pool.query('SELECT pairing_digest, connection_digest FROM ads_wordpress_installations')).rows[0];
    expect(stored.pairing_digest).toBeNull();
    expect(stored.connection_digest).not.toBe(data.connectionToken);
    const connection = await (await request('connection', 'GET', data.connectionToken)).json() as { data: { slots: { tag: string }[] } };
    expect(connection.data.slots.map((slot: { tag: string }) => slot.tag)).toEqual(['cf-slot-network-valid']);
    expect(connection.data).not.toHaveProperty('promoterId');
    const diagnosticsPath = 'connection/slots/' + slotId + '/diagnostics';
    expect((await request(diagnosticsPath)).status).toBe(401);
    expect((await request('connection/slots/' + randomUUID() + '/diagnostics', 'GET', data.connectionToken)).status).toBe(404);
    const diagnostics = async () => (await request(diagnosticsPath, 'GET', data.connectionToken)).json();
    expect(await diagnostics()).toMatchObject({ data: { deliveryObserved: false, firstValidPaidImpressionAt: null } });
    const house = randomUUID();
    const paid = randomUUID();
    await pool.query(`INSERT INTO ads_serves VALUES
      ($1, $3, $4, 'cf-slot-network-valid', now(), 'normal', 'house'),
      ($2, $3, $4, 'cf-slot-network-valid', now(), 'normal', 'paid')`, [house, paid, website, promoter]);
    await pool.query(`INSERT INTO ads_interactions VALUES
      ($1, $3, $4, 'viewable_impression', true, now()),
      ($2, $3, $4, 'viewable_impression', false, now())`, [house, paid, slotId, promoter]);
    expect(await diagnostics()).toMatchObject({ data: { deliveryObserved: true, firstValidPaidImpressionAt: null } });
    await pool.query("INSERT INTO ads_interactions VALUES ($1, $2, $3, 'viewable_impression', true, now())", [paid, slotId, promoter]);
    expect(await diagnostics()).toMatchObject({ data: { deliveryObserved: true, firstValidPaidImpressionAt: expect.any(String) } });
    expect((await request(ownerPath, 'DELETE', ownerToken())).status).toBe(200);
    expect((await request('connection', 'GET', data.connectionToken)).status).toBe(401);
    expect((await request(diagnosticsPath, 'GET', data.connectionToken)).status).toBe(404);
  });
});
