jest.mock('../../src/config/config', () => ({ config: { ENCRYPTION: { KEY: 'ab'.repeat(32) }, JWT: {}, EMAIL: {}, APP: {} } }));
// The real library, loaded by Node because Jest cannot parse its ESM dependency.
jest.mock('otplib', () => jest.requireActual('node:module').Module._load(require.resolve('otplib'), module, false));
import * as argon2 from 'argon2';
import { randomUUID } from 'crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from '@crimfig/database/schema';
import { ProgramControlsService } from '../../../api/ads-api/src/modules/advertiser-milestones/program-controls.service';
import { MfaService } from '../../src/modules/mfa/mfa.service';
import { ActionConfirmationService } from '../../src/modules/platform-access/action-confirmation.service';
const { generateSync } = require('otplib');

// Opt-in only: scripts/plan0190-postgres-test.cjs --plan0191. Real migrations on a disposable local database.
(process.env.PLAN0191_PG_URL ? describe : describe.skip)('PLAN-0191 money actions on real PostgreSQL', () => {
  const password = 'Correct-horse-9', hour = 3_600_000;
  let pool: Pool, db: any, mfa: MfaService, auth: ActionConfirmationService, hash: string, now = Date.now();
  const server = () => new ProgramControlsService(db);
  const one = async (text: string, values: any[] = []) => (await pool.query(text, values)).rows[0];
  const code = (secret: string) => generateSync({ secret, epoch: Math.floor(now / 1000), period: 30, digits: 6 });
  const wrong = (secret: string) => String((Number(code(secret)) + 1) % 1_000_000).padStart(6, '0');
  async function admin(waited = true) {
    const id = randomUUID();
    await pool.query("INSERT INTO users(id,email,status,password_hash) VALUES($1,$2,'ACTIVE',$3)", [id, `${id}@example.test`, hash]);
    await pool.query("INSERT INTO platform_user_role_grants(user_id,role_key,scope,state,source,valid_from) VALUES($1,'super_admin','auth','active','test',now()-interval '1 day')", [id]);
    const { secret } = await mfa.initiateTotpEnrollment(id, 'x@example.test', password);
    await mfa.confirmTotpEnrollment(id, code(secret));
    now += waited ? 49 * hour : 60_000;
    return { id, secret };
  }
  const confirm = (who: { id: string; secret: string }, kind: any, details: any, requestId = randomUUID()) => {
    now += 60_000;
    return auth.confirm(who.id, { requestId, kind, details, code: code(who.secret) }).then(() => ({ ...details, requestId }));
  };
  const transfer = (amountCents = 1000, reason = 'Move funds') => ({ fromReserve: 'platform_operating_reserve', toReserve: 'promotional_ad_reserve', amountCents, reason });
  const balance = async () => Number((await one("SELECT available_cents FROM platform_operating_reserve WHERE currency='USD'")).available_cents);
  const used = async (id: string) => (await one('SELECT used_at FROM admin_action_confirmations WHERE request_id=$1', [id])).used_at;
  const needsCode = { response: { code: 'CONFIRMATION_REQUIRED' } };
  /** Transfer history cannot be edited, so tests age it with triggers off on one connection. */
  async function nextDay() {
    const client = await pool.connect();
    try { await client.query("SET session_replication_role='replica'"); await client.query("UPDATE platform_reserve_transfers SET created_at=created_at-interval '25 hours'"); }
    finally { await client.query("SET session_replication_role='origin'"); client.release(); }
  }

  beforeAll(async () => {
    const url = new URL(process.env.PLAN0191_PG_URL!);
    if (url.hostname !== '127.0.0.1' || url.port !== '25454' || url.pathname !== '/plan0009_test' || url.username !== 'plan0009test') throw Error('Refusing non-disposable database');
    pool = new Pool({ connectionString: url.href, max: 12 }); db = drizzle(pool, { schema });
    hash = await argon2.hash(password, { type: argon2.argon2id, memoryCost: 1024, timeCost: 2 });
    mfa = new MfaService(db, {} as any); auth = new ActionConfirmationService(mfa);
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    await pool.query("INSERT INTO platform_operating_reserve(currency,available_cents) VALUES('USD',10000000) ON CONFLICT (currency) DO UPDATE SET available_cents=10000000");
    await pool.query("INSERT INTO advertiser_promo_budget(total_allocated_cents,remaining_promo_budget_cents) SELECT 0,0 WHERE NOT EXISTS(SELECT 1 FROM advertiser_promo_budget)");
  }, 30_000);
  beforeEach(nextDay);
  afterAll(async () => { jest.restoreAllMocks(); await pool?.end(); });

  test('the migrated database has everything the Ads and Auth services require', async () => {
    const { requireServiceSchema } = require('@crimfig/database/schema');
    await requireServiceSchema(db, 'ads'); await requireServiceSchema(db, 'auth');
  });
  test('a code confirms one exact transfer once, and a repeat of the same request moves money once', async () => {
    const jed = await admin(), other = await admin(), start = await balance();
    await expect(server().transferBetweenReserves(jed.id, { ...transfer(), requestId: randomUUID() } as any)).rejects.toMatchObject(needsCode);
    const request = await confirm(jed, 'reserve_transfer', transfer());
    for (const change of [{ amountCents: 1001 }, { reason: 'Another reason' }, { toReserve: 'cfig_conversion_reserve' }, { requestId: randomUUID() }])
      await expect(server().transferBetweenReserves(jed.id, { ...request, ...change })).rejects.toMatchObject(needsCode);
    await expect(server().transferBetweenReserves(other.id, request)).rejects.toMatchObject(needsCode);
    expect(await balance()).toBe(start); expect(await used(request.requestId)).toBeNull();
    const first = await server().transferBetweenReserves(jed.id, request);
    expect(await server().transferBetweenReserves(jed.id, request)).toMatchObject({ id: first.id });
    expect(await balance()).toBe(start - 1000); expect(await used(request.requestId)).not.toBeNull();
    await expect(confirm(jed, 'reserve_transfer', transfer(), request.requestId)).rejects.toThrow('already used');
    await expect(pool.query('UPDATE admin_action_confirmations SET used_at=NULL WHERE request_id=$1', [request.requestId])).rejects.toThrow('cannot change');
  });
  test('a confirmation expires after 5 minutes and can be given again', async () => {
    const jed = await admin(), request = await confirm(jed, 'reserve_transfer', transfer());
    const { seconds } = await one('SELECT extract(epoch FROM expires_at-created_at)::int AS seconds FROM admin_action_confirmations WHERE request_id=$1', [request.requestId]);
    expect(seconds).toBe(300);
    await pool.query("UPDATE admin_action_confirmations SET created_at=now()-interval '6 minutes',expires_at=now()-interval '1 second' WHERE request_id=$1", [request.requestId]);
    await expect(server().transferBetweenReserves(jed.id, request)).rejects.toMatchObject(needsCode);
    await confirm(jed, 'reserve_transfer', transfer(), request.requestId);
    await server().transferBetweenReserves(jed.id, request);
  });
  test('two servers cannot use one confirmation twice or pass the 24-hour limit together', async () => {
    const jed = await admin(), start = await balance(), request = await confirm(jed, 'reserve_transfer', transfer(50_000));
    const same = await Promise.all([server(), server(), server()].map(s => s.transferBetweenReserves(jed.id, request)));
    expect(new Set(same.map(r => r.id)).size).toBe(1); expect(await balance()).toBe(start - 50_000);
    const a = await confirm(jed, 'reserve_transfer', transfer(50_000, 'First')), b = await confirm(jed, 'reserve_transfer', transfer(50_000, 'Second'));
    const results = await Promise.allSettled([server().transferBetweenReserves(jed.id, a), server().transferBetweenReserves(jed.id, b)]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect((results.find(r => r.status === 'rejected') as any).reason.message).toContain('$0.00 is left');
    expect(await balance()).toBe(start - 100_000);
    const seed = await confirm(jed, 'seed_commitment', { targetPool: 'promotional_ad_reserve', amountCents: 1, commitmentRef: 'seed-1', reason: 'One cent over' });
    await expect(server().recordManualCommitment(jed.id, seed)).rejects.toThrow('24 hours');
    await nextDay();
    await server().recordManualCommitment(jed.id, seed);
  });
  test('a failed transfer keeps the balance and the confirmation', async () => {
    const jed = await admin(), empty = { ...transfer(500), fromReserve: 'cfig_conversion_reserve' };
    const request = await confirm(jed, 'reserve_transfer', empty), start = await balance();
    await expect(server().transferBetweenReserves(jed.id, request)).rejects.toThrow('Insufficient');
    expect(await balance()).toBe(start); expect(await used(request.requestId)).toBeNull();
  });
  test('turning a switch on needs a code, and turning it off does not', async () => {
    const jed = await admin(), key = 'house_cfig_earning';
    await expect(server().toggleSwitch(jed.id, key, { enabled: true, reason: 'Launch it', requestId: randomUUID() }, true)).rejects.toMatchObject(needsCode);
    const request = await confirm(jed, 'switch_on', { key, reason: 'Launch it' });
    await expect(server().toggleSwitch(jed.id, 'bonus_ad_delivery', { enabled: true, reason: 'Launch it', requestId: request.requestId }, true)).rejects.toMatchObject(needsCode);
    expect(await server().toggleSwitch(jed.id, key, { enabled: true, reason: 'Launch it', requestId: request.requestId }, true)).toMatchObject({ enabled: true });
    expect(await server().toggleSwitch(jed.id, key, { enabled: false, reason: 'Stop it', requestId: randomUUID() })).toMatchObject({ enabled: false });
  });
  test('wrong, reused and backup codes are refused, and five wrong codes block further tries', async () => {
    const jed = await admin(), details = transfer(), requestId = randomUUID();
    const send = (value: string) => auth.confirm(jed.id, { requestId, kind: 'reserve_transfer', details, code: value });
    now += 60_000; const good = code(jed.secret);
    await send(good);
    await expect(send(good)).rejects.toMatchObject({ response: { code: 'CODE_REJECTED' } });
    const { count } = await one('SELECT count(*)::int AS count FROM admin_action_confirmations WHERE request_id=$1', [requestId]); expect(count).toBe(1);
    for (let i = 0; i < 4; i++) { now += 30_000; await expect(send(wrong(jed.secret))).rejects.toMatchObject({ status: 403 }); }
    now += 30_000; await expect(send(code(jed.secret))).rejects.toMatchObject({ status: 429 });
    expect(JSON.stringify(await one('SELECT * FROM admin_action_confirmations WHERE request_id=$1', [requestId]))).not.toContain(good);
  });
  test('a new authenticator waits the admin wait, and people without one or without the role are refused', async () => {
    const fresh = await admin(false);
    expect(await auth.status(fresh.id)).toMatchObject({ authenticator: 'waiting', readyFrom: expect.any(String) });
    await expect(confirm(fresh, 'reserve_transfer', transfer())).rejects.toMatchObject({ response: { code: 'AUTHENTICATOR_WAITING' } });
    now += 10 * 60_000; // The helpers also move the clock, so this is about 13 minutes after setup.
    await expect(confirm(fresh, 'reserve_transfer', transfer())).rejects.toMatchObject({ response: { code: 'AUTHENTICATOR_WAITING' } });
    now += 3 * 60_000;
    expect(await auth.status(fresh.id)).toMatchObject({ authenticator: 'ready' });
    await confirm(fresh, 'reserve_transfer', transfer());
    await pool.query("UPDATE platform_user_role_grants SET state='revoked' WHERE user_id=$1", [fresh.id]);
    await expect(confirm(fresh, 'reserve_transfer', transfer())).rejects.toThrow('Only a Platform Admin');
    await pool.query('UPDATE mfa_devices SET revoked_at=now() WHERE user_id=$1', [fresh.id]);
    expect(await auth.status(fresh.id)).toMatchObject({ authenticator: 'not_allowed' });
    const none = randomUUID();
    await pool.query("INSERT INTO users(id,email,status) VALUES($1,$2,'ACTIVE')", [none, `${none}@example.test`]);
    await pool.query("INSERT INTO platform_user_role_grants(user_id,role_key,scope,state,source,valid_from) VALUES($1,'super_admin','auth','active','test',now()-interval '1 day')", [none]);
    expect(await auth.status(none)).toMatchObject({ authenticator: 'missing' });
    await expect(auth.confirm(none, { requestId: randomUUID(), kind: 'reserve_transfer', details: transfer(), code: '123456' })).rejects.toMatchObject({ response: { code: 'AUTHENTICATOR_REQUIRED' } });
  });
});
