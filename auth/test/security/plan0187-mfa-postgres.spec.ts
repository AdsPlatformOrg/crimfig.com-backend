jest.mock('../../src/config/config', () => ({ config: { ENCRYPTION: { KEY: 'ab'.repeat(32) }, JWT: { ACCESS_SECRET: 'plan0187-test-secret' }, EMAIL: {}, APP: {} } }));
// The real library, loaded by Node because Jest cannot parse its ESM dependency.
jest.mock('otplib', () => jest.requireActual('node:module').Module._load(require.resolve('otplib'), module, false));
/** Most tests here only need a simple answer. The password warning test reads the saved access instead. */
const mockRealAdmins = { on: false };
jest.mock('../../src/modules/mfa/mfa.policy', () => { const actual = jest.requireActual('../../src/modules/mfa/mfa.policy'); return { ...actual, isPlatformAdministrator: async (_db: unknown, id: string) => !id.startsWith('00000000'), isAdministratorAnywhere: async (db: unknown, id: string) => mockRealAdmins.on ? actual.isAdministratorAnywhere(db, id) : !id.startsWith('00000000') }; });
import { ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard } from '@nestjs/throttler';
import * as argon2 from 'argon2';
import { randomUUID as id } from 'crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { Pool } from 'pg';
import * as schema from '@crimfig/database/schema';
import { AuthController } from '../../src/modules/auth/auth.controller';
import { AuthService } from '../../src/modules/auth/auth.service';
import { AuthStaffGrants } from '../../src/security/auth-staff-grants';
import { securityNoticeText } from '../../src/modules/email/security-notice-text';
import { MfaService } from '../../src/modules/mfa/mfa.service';
import { PlatformAccessService } from '../../src/modules/platform-access/platform-access.service';
const { generateSync } = require('otplib');
const setup = require('../../../scripts/financial-reviewer-setup.cjs');

// Opt-in only, against a disposable local database. Uses its own schema.
const run = process.env.PLAN0009_PG_URL ? describe : describe.skip;
run('PLAN-0187 two-step sign-in on real PostgreSQL', () => {
  const space = 'plan0187_mfa', password = 'Correct-horse-9', hour = 3_600_000;
  let pool: Pool, db: any, mfa: MfaService, access: PlatformAccessService, hash: string, now = 1_900_000_000_000;
  const tokens = { issueTokenPair: jest.fn().mockResolvedValue({ accessToken: 'a', refreshToken: 'r', expiresIn: 900 }) };
  const sql = async (text: string, values: unknown[] = []) => (await pool.query(text, values)).rows;
  const code = (secret: string, at = now) => generateSync({ secret, epoch: Math.floor(at / 1000), period: 30, digits: 6 });
  const tick = (ms = 60_000) => { now += ms; };
  const user = async (admin = false) => {
    const user = id();
    await sql("INSERT INTO users(id,email,status,password_hash) VALUES($1,$2,'ACTIVE',$3)", [user, `${user}@example.test`, hash]);
    if (admin) await sql("INSERT INTO platform_user_role_grants(user_id,role_key,scope) VALUES($1,'super_admin','auth')", [user]);
    return user;
  };
  const enrol = async (user: string) => {
    const { secret } = await mfa.initiateTotpEnrollment(user, 'x@example.test', password);
    const { backupCodes } = await mfa.confirmTotpEnrollment(user, code(secret)); tick();
    return { secret, backupCodes };
  };
  const emails = async (user: string) => (await sql('SELECT kind FROM security_email_outbox WHERE user_id=$1 ORDER BY created_at,id', [user])).map(r => r.kind);
  const login = (user: string, value: string) => mfa.verifyLoginChallenge(user, value);
  const wrong = (secret: string) => String((Number(code(secret)) + 1) % 1_000_000).padStart(6, '0');

  beforeAll(async () => {
    const url = new URL(process.env.PLAN0009_PG_URL!);
    if (url.hostname !== '127.0.0.1' || !['25432', '25444', '25452'].includes(url.port) || url.pathname !== '/plan0009_test' || url.username !== 'plan0009test') throw Error('Refusing non-disposable database');
    pool = new Pool({ connectionString: url.href, max: 6, options: `-c search_path=${space}` }); db = drizzle(pool, { schema });
    await sql(`CREATE SCHEMA ${space}`);
    const columns = (table: any) => Object.values(require('drizzle-orm').getTableColumns(table)) as any[];
    for (const e of [...new Set([schema.users, schema.mfaDevices, schema.billingBankAccounts].flatMap(t => columns(t)).map(c => c.enum).filter(Boolean))] as any[])
      await sql(`CREATE TYPE "${e.enumName}" AS ENUM (${e.enumValues.map((v: string) => `'${v}'`).join(',')})`);
    const { PgDialect } = require('drizzle-orm/pg-core');
    for (const [name, table] of [['users', schema.users], ['mfa_devices', schema.mfaDevices], ['refresh_tokens', schema.refreshTokens], ['billing_bank_accounts', schema.billingBankAccounts]] as any[])
      await sql(`CREATE TABLE ${name} (${columns(table).filter(c => c.name !== 'confirmed_at').map(c => `"${c.name}" ${c.getSQLType()}${c.primary ? ' PRIMARY KEY' : ''}` +
        (c.default === undefined ? '' : ' DEFAULT ' + (c.default?.queryChunks ? new PgDialect().sqlToQuery(c.default).sql : typeof c.default === 'string' ? `'${c.default}'` : String(c.default)))).join(',')})`);
    await sql(`CREATE TABLE platform_roles(key text PRIMARY KEY,scopes text[]); INSERT INTO platform_roles VALUES('super_admin','{auth,auth_finance}');
      CREATE TABLE platform_user_role_grants(user_id uuid,role_key text,scope text,state text DEFAULT 'active',valid_from timestamptz DEFAULT now()-interval '1 day',expires_at timestamptz,version integer DEFAULT 1)`);
    for (const file of ['0027_financial_auth_challenges.sql', '0069_mfa_confirmation_and_reset.sql', '0070_withdrawal_requests.sql'])
      await sql(readFileSync(resolve(__dirname, '../../../database/migrations', file), 'utf8').replace(/public\./g, `${space}.`));
    hash = await argon2.hash(password, { type: argon2.argon2id, memoryCost: 1024, timeCost: 2 });
    mfa = new MfaService(db, tokens as any); access = new PlatformAccessService(db, mfa);
    jest.spyOn(Date, 'now').mockImplementation(() => now);
  }, 30_000);
  beforeEach(() => { jest.clearAllMocks(); tick(hour); });
  afterAll(async () => { jest.restoreAllMocks(); await pool?.query(`DROP SCHEMA IF EXISTS ${space} CASCADE`); await pool?.end(); });

  test('setup needs the password, keeps secrets encrypted, and shows backup codes once without emailing them', async () => {
    const owner = await user();
    await expect(mfa.initiateTotpEnrollment(owner, 'x@example.test', 'wrong')).rejects.toThrow('Password');
    expect(await sql('SELECT 1 FROM mfa_devices WHERE user_id=$1', [owner])).toHaveLength(0);
    const { secret, backupCodes } = await enrol(owner);
    expect(new Set(backupCodes).size).toBe(8);
    const saved = JSON.stringify(await sql('SELECT * FROM mfa_devices WHERE user_id=$1', [owner]));
    for (const value of [secret, ...backupCodes]) expect(saved).not.toContain(value);
    const outbox = await sql('SELECT * FROM security_email_outbox WHERE user_id=$1', [owner]); expect(outbox.map(r => r.kind)).toEqual(['two_step_on']);
    for (const value of [secret, ...backupCodes]) expect(JSON.stringify(outbox)).not.toContain(value);
    expect((await mfa.getMfaStatus(owner))).toMatchObject({ mfaEnabled: true, backupCodesRemaining: 8, enrollmentAvailable: false });
    await expect(mfa.initiateTotpEnrollment(owner, 'x@example.test', password)).rejects.toThrow('already on');
  });
  test('a wrong first code turns nothing on; restarting replaces the old secret; an old setup expires', async () => {
    const owner = await user(), first = await mfa.initiateTotpEnrollment(owner, 'x@example.test', password);
    await expect(mfa.confirmTotpEnrollment(owner, wrong(first.secret))).rejects.toThrow('not accepted');
    const second = await mfa.initiateTotpEnrollment(owner, 'x@example.test', password);
    await expect(mfa.confirmTotpEnrollment(owner, code(first.secret))).rejects.toThrow('not accepted');
    tick(16 * 60_000);
    await expect(mfa.confirmTotpEnrollment(owner, code(second.secret))).rejects.toThrow('expired');
    expect((await sql('SELECT mfa_enabled FROM users WHERE id=$1', [owner]))[0].mfa_enabled).toBe(false);
  });
  test('sign-in rejects a wrong or reused code, even in parallel, and issues one session', async () => {
    const owner = await user(), { secret } = await enrol(owner);
    await expect(login(owner, wrong(secret))).rejects.toThrow('not accepted');
    const results = await Promise.allSettled([1, 2, 3].map(() => login(owner, code(secret))));
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(tokens.issueTokenPair).toHaveBeenCalledTimes(1);
  });
  test('the code just before the current one works; an older one does not', async () => {
    const owner = await user(), { secret } = await enrol(owner);
    await expect(login(owner, code(secret, now - 60_000 - 30_000))).rejects.toThrow();
    await login(owner, code(secret, now - 30_000)); expect(tokens.issueTokenPair).toHaveBeenCalledTimes(1);
  });
  test('a backup code signs in once and never approves money', async () => {
    const owner = await user(), { backupCodes } = await enrol(owner); tick(49 * hour);
    expect(await db.transaction((tx: any) => mfa.consumeFinancialTotp(tx, owner, backupCodes[0], now))).toBe(false);
    await login(owner, backupCodes[0].toLowerCase());
    await expect(login(owner, backupCodes[0])).rejects.toThrow('not accepted');
    expect(tokens.issueTokenPair).toHaveBeenCalledTimes(1);
  });
  test('five failures lock out even a correct code, for one account only, until 15 minutes pass', async () => {
    const owner = await user(), other = await user(), a = await enrol(owner), b = await enrol(other);
    for (let i = 0; i < 5; i++) await expect(login(owner, wrong(a.secret))).rejects.toThrow('not accepted');
    await expect(login(owner, code(a.secret))).rejects.toMatchObject({ status: 429 });
    await login(other, code(b.secret)); expect(tokens.issueTokenPair).toHaveBeenCalledTimes(1);
    tick(16 * 60_000); await login(owner, code(a.secret)); expect(tokens.issueTokenPair).toHaveBeenCalledTimes(2);
  });
  test('suspended and unenrolled accounts get no session', async () => {
    const owner = await user(), { secret } = await enrol(owner), plain = await user();
    await sql("UPDATE users SET status='SUSPENDED' WHERE id=$1", [owner]);
    await expect(login(owner, code(secret))).rejects.toThrow('not available');
    await expect(login(plain, '123456')).rejects.toThrow('not available');
    expect(tokens.issueTokenPair).not.toHaveBeenCalled();
  });
  test('an enrolled account can still sign in when setup is closed', async () => {
    const closed = `00000000-0000-4000-8000-${id().slice(24)}`, source = await user(), { secret } = await enrol(source);
    await sql("INSERT INTO users(id,email,status,password_hash,mfa_enabled) VALUES($1,'closed@example.test','ACTIVE',$2,true)", [closed, hash]);
    await sql("UPDATE mfa_devices SET user_id=$1 WHERE user_id=$2", [closed, source]);
    await expect(mfa.initiateTotpEnrollment(closed, 'x', password)).rejects.toThrow('administrator');
    await login(closed, code(secret)); expect(tokens.issueTokenPair).toHaveBeenCalledTimes(1);
  });
  test('money approval waits 48 hours from confirmation; a device without a confirmation time never approves', async () => {
    const owner = await user(), { secret } = await enrol(owner);
    const approve = () => db.transaction((tx: any) => mfa.consumeFinancialTotp(tx, owner, code(secret), now));
    expect(await approve()).toBe(false); tick(47 * hour); expect(await approve()).toBe(false);
    tick(hour); expect(await approve()).toBe(true); expect(await approve()).toBe(false);
    await sql("UPDATE mfa_devices SET confirmed_at=NULL WHERE user_id=$1", [owner]); tick(); expect(await approve()).toBe(false);
  });
  test('turning off needs the password and a code', async () => {
    const owner = await user(), { secret } = await enrol(owner);
    await expect(mfa.disableMfa(owner, 'wrong', code(secret))).rejects.toThrow('Password');
    await expect(mfa.disableMfa(owner, password, wrong(secret))).rejects.toThrow('not accepted');
    await mfa.disableMfa(owner, password, code(secret));
    expect(await mfa.getMfaStatus(owner)).toMatchObject({ mfaEnabled: false, backupCodesRemaining: 0 });
    expect(await emails(owner)).toEqual(expect.arrayContaining(['two_step_on', 'two_step_off']));
  });
  test('an administrator password change also warns the security addresses, and nobody else\'s does', async () => {
    const reset = (sub: string) => AuthService.prototype.resetPassword.call({ db, verifyEmailToken: () => ({ sub }), logger: { audit: () => {} } } as any, { token: 't', newPassword: 'New-password-10' } as any);
    const warnings = async (who: string) => sql("SELECT kind,user_id,detail FROM security_email_outbox WHERE kind='admin_password_changed' AND event_key LIKE $1", [`admin-password-changed:${who}:%`]);
    const owner = await user(), admin = await user(true);
    mockRealAdmins.on = true; try { await reset(owner); await reset(admin); } finally { mockRealAdmins.on = false; }
    expect(await emails(owner)).toEqual(['password_changed']); expect(await emails(admin)).toEqual(['password_changed']);
    expect(await warnings(owner)).toEqual([]); expect(await warnings(admin)).toEqual([{ kind: 'admin_password_changed', user_id: null, detail: {} }]);
  });
  test('a reset refuses a password sign-up would refuse and writes nothing, then accepts a strong one', async () => {
    const jwt = new JwtService({}), owner = await user(), session = id();
    const module = await Test.createTestingModule({ controllers: [AuthController], providers: [{ provide: AuthService, useValue: new AuthService(db, tokens as any, {} as any, jwt) }, { provide: AuthStaffGrants, useValue: {} }] })
      .overrideGuard(ThrottlerGuard).useValue({ canActivate: () => true }).compile();
    const app = module.createNestApplication({ logger: false });
    // Same options as main.ts.
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true, transformOptions: { enableImplicitConversion: true } }));
    try {
      await app.listen(0, '127.0.0.1');
      const url = `${await app.getUrl()}/auth/reset-password`, token = jwt.sign({ sub: owner, email: 'x@example.test', purpose: 'password_reset' }, { secret: 'plan0187-test-secret', expiresIn: '15m' });
      const reset = async (newPassword?: string) => (await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token, newPassword }) })).status;
      await sql('INSERT INTO refresh_tokens(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,$4)', [session, owner, session, new Date(now + hour)]);
      const state = async () => ({ users: await sql('SELECT * FROM users WHERE id=$1', [owner]), sessions: await sql('SELECT * FROM refresh_tokens WHERE user_id=$1', [owner]), emails: await emails(owner) });
      const before = await state();
      for (const bad of [undefined, '', 'Abcde1!', 'Ab1!' + 'x'.repeat(125), 'abcdefg1!', 'ABCDEFG1!', 'Abcdefgh!', 'Abcdefgh1']) expect([bad, await reset(bad)]).toEqual([bad, 400]);
      expect(await state()).toEqual(before);
      expect(await reset('Abcdef1!')).toBe(200);
      const after = await state();
      expect(await argon2.verify(after.users[0].password_hash, 'Abcdef1!')).toBe(true);
      expect(after.sessions[0].revoked_at).not.toBeNull(); expect(after.emails).toEqual(['password_changed']);
    } finally { await app.close(); }
  }, 30_000);
  test('administrator access emails say whose access changed, where, and until when', () => {
    const given = securityNoticeText('admin_access_given', { scope: 'auth_finance', audience: 'account', expiresAt: '2027-01-31T10:00:00.000Z' });
    expect(given.body).toBe('Administrator access was given to your CrimFig account. Area: Withdrawal approvals. It ends on 2027-01-31.'); expect(given.ignore).toContain('contact support');
    const removed = securityNoticeText('admin_access_removed', { scope: 'billing', audience: 'security' });
    expect(removed.body).toBe('Administrator access was removed from a CrimFig account. Area: Billing.'); expect(removed.ignore).toContain('administrator list');
  });
  describe('reset', () => {
    const request = async (user: string) => { await mfa.requestReset(user); return (await sql("SELECT id FROM auth_mfa_resets WHERE user_id=$1 AND state='pending'", [user]))[0].id; };
    test('a different administrator with their own code resets it, ending every session', async () => {
      const owner = await user(), admin = await user(true), approver = await enrol(admin); await enrol(owner);
      await sql("INSERT INTO refresh_tokens(user_id,app_id,family_id,token_hash,expires_at) VALUES($1,$2,$2,$3,now()+interval '1 day')", [owner, id(), id()]);
      const reset = await request(owner); expect(await request(owner)).toBe(reset);
      // Administrator codes are checked against the database clock.
      now = Date.now(); jest.spyOn(Date, 'now').mockRestore(); const real = Date.now(); jest.spyOn(Date, 'now').mockImplementation(() => now); now = real;
      await sql("UPDATE mfa_devices SET confirmed_at=now()-interval '3 days' WHERE user_id=$1", [admin]);
      await sql("UPDATE auth_mfa_resets SET expires_at=now()+interval '1 day' WHERE id=$1", [reset]);
      const decide = (actor: string, value: string) => access.decideMfaReset(actor, reset, { decision: 'approve', reason: 'Checked by video call', code: value });
      await expect(decide(owner, '123456')).rejects.toThrow('Platform Admin');
      await expect(decide(admin, wrong(approver.secret))).rejects.toThrow('authenticator');
      expect((await mfa.getMfaStatus(owner)).mfaEnabled).toBe(true);
      await sql("INSERT INTO auth_financial_identities VALUES($1,'same-person',true,now()),($2,'same-person',true,now())", [owner, admin]);
      await expect(decide(admin, code(approver.secret))).rejects.toThrow('different person');
      await sql("UPDATE auth_financial_identities SET person_id='other' WHERE user_id=$1", [admin]);
      expect(await access.mfaResets(admin)).toHaveLength(1);
      await expect(decide(admin, code(approver.secret))).resolves.toEqual({ id: reset, state: 'approved' });
      expect((await mfa.getMfaStatus(owner)).mfaEnabled).toBe(false);
      expect(await sql('SELECT 1 FROM refresh_tokens WHERE user_id=$1 AND revoked_at IS NULL', [owner])).toHaveLength(0);
      expect((await sql("SELECT active,recovery_cleared_at>now()+interval '47 hours' AS waits FROM auth_financial_identities WHERE user_id=$1", [owner]))[0]).toEqual({ active: true, waits: true });
      expect(await emails(owner)).toContain('two_step_reset');
      await expect(decide(admin, code(approver.secret))).rejects.toThrow('already decided');
    });
    test('an administrator cannot reset themself, and an account without two-step sign-in cannot ask', async () => {
      const admin = await user(true); await expect(mfa.requestReset(admin)).rejects.toThrow('not available');
      const { secret } = await enrol(admin), reset = await request(admin);
      await expect(access.decideMfaReset(admin, reset, { decision: 'approve', reason: 'self service', code: code(secret) })).rejects.toThrow('different person');
      await expect(sql("UPDATE auth_mfa_resets SET state='approved',decided_by=user_id,decided_at=now(),reason='self' WHERE id=$1", [reset])).rejects.toThrow();
    });
  });
  describe('operator identity setup', () => {
    const people = { operator: 'Ada', verifiedBy: 'Ben' };
    const act = async (input: object) => { const client = await pool.connect(); try { return await setup.identity(client, { command: 'identity', personId: 'person-1', ...people, ...input }); } finally { client.release(); } };
    test('needs confirmed two-step sign-in and two named people, then waits 48 hours', async () => {
      const owner = await user(); await expect(act({ userId: owner })).rejects.toThrow('two-step'); await enrol(owner);
      await expect(act({ userId: owner, verifiedBy: ' ada ' })).rejects.toThrow('Two different');
      const result = await act({ userId: owner }); expect(result.active).toBe(true);
      expect((await sql("SELECT recovery_cleared_at-now()>interval '47 hours 59 minutes' AS waits FROM auth_financial_identities WHERE user_id=$1", [owner]))[0].waits).toBe(true);
      await expect(act({ userId: owner, personId: 'person-2' })).rejects.toThrow('different person');
      await sql("UPDATE auth_financial_identities SET recovery_cleared_at=now() WHERE user_id=$1", [owner]); await sql("UPDATE users SET password_hash='changed' WHERE id=$1", [owner]);
      expect((await sql("SELECT active,recovery_cleared_at>now()+interval '47 hours' AS waits FROM auth_financial_identities WHERE user_id=$1", [owner]))[0]).toEqual({ active: true, waits: true });
      await expect(sql('DELETE FROM auth_financial_identity_audit')).rejects.toThrow('append-only');
    });
  });
});
