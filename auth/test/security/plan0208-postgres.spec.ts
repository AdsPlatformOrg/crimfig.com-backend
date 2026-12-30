jest.mock('../../src/config/config', () => ({ config: { NODE_ENV: 'test', IS_PRODUCTION: false, ENCRYPTION: { KEY: 'ab'.repeat(32) }, APP: { AUTH_WEB_URL: 'https://auth.example.test', ADS_WEB_URL: 'https://ads.example.test' },
  JWT: { ACCESS_SECRET: 'plan0208-test-secret', ACCESS_EXPIRES_IN: '15m', REFRESH_EXPIRES_DAYS: 30, MFA_CHALLENGE_EXPIRES_IN: '5m' }, SECURITY: {}, DEFAULTS: {}, EMAIL: { FROM: 'no-reply@example.test', FROM_NAME: 'CrimFig' } } }));
// The real library, loaded by Node because Jest cannot parse its ESM dependency.
jest.mock('otplib', () => jest.requireActual('node:module').Module._load(require.resolve('otplib'), module, false));
import { ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard } from '@nestjs/throttler';
import * as argon2 from 'argon2';
import { randomUUID } from 'crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from '@crimfig/database/schema';
import { AuthController } from '../../src/modules/auth/auth.controller';
import { AuthService } from '../../src/modules/auth/auth.service';
import { EmailService } from '../../src/modules/email/email.service';
import { EmailCodeService } from '../../src/modules/mfa/email-code.service';
import { MfaController } from '../../src/modules/mfa/mfa.controller';
import { MfaService } from '../../src/modules/mfa/mfa.service';
import { ActionConfirmationService } from '../../src/modules/platform-access/action-confirmation.service';
import { PlatformAccessService } from '../../src/modules/platform-access/platform-access.service';
import { TokensService } from '../../src/modules/tokens/tokens.service';
import { AuthStaffGrants } from '../../src/security/auth-staff-grants';
const { generateSync } = require('otplib');
jest.setTimeout(30_000); // Real password hashing and database work, on a computer that may be busy.

// Opt-in only: scripts/plan0190-postgres-test.cjs --plan0208. Real migrations, routes and services on a disposable local database. Only the email provider is fake.
(process.env.PLAN0208_PG_URL ? describe : describe.skip)('PLAN-0208 email codes for staff sign-in on real PostgreSQL', () => {
  const password = 'Correct-horse-9', minute = 60_000, hour = 60 * minute;
  let pool: Pool, db: any, app: any, base: string, mfa: MfaService, jwt: JwtService, hash: string, now = Date.now(), mailWorks = true;
  const sent: { to: string; subject: string; textContent: string; htmlContent: string }[] = [], logs: string[] = [];
  const sql = async (text: string, values: unknown[] = []) => (await pool.query(text, values)).rows;
  const totp = (secret: string) => generateSync({ secret, epoch: Math.floor(now / 1000), period: 30, digits: 6 });
  const other = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, '0');

  async function person({ role, withApp = false }: { role?: [string, string]; withApp?: boolean } = {}) {
    const id = randomUUID(), email = `${id}@example.test`;
    await sql("INSERT INTO users(id,email,status,is_email_verified,password_hash) VALUES($1,$2,'ACTIVE',true,$3)", [id, email, hash]);
    if (role) await sql("INSERT INTO platform_user_role_grants(user_id,role_key,scope,state,source,valid_from) VALUES($1,$2,$3,'active','test',now()-interval '1 day')", [id, ...role]);
    let secret = '', backup: string[] = [];
    if (withApp) {
      // Only Platform Admins can set one up, so others are given the role for the setup only.
      const borrowed = role?.[0] !== 'super_admin';
      if (borrowed) await sql("INSERT INTO platform_user_role_grants(user_id,role_key,scope,state,source,valid_from) VALUES($1,'super_admin','auth','active','setup',now()-interval '1 day')", [id]);
      secret = (await mfa.initiateTotpEnrollment(id, email, password)).secret;
      backup = (await mfa.confirmTotpEnrollment(id, totp(secret))).backupCodes;
      if (borrowed) await sql("DELETE FROM platform_user_role_grants WHERE user_id=$1 AND source='setup'", [id]);
      now += 49 * hour;
    }
    return { id, email, secret, backup };
  }
  const admin = (withApp = false) => person({ role: ['super_admin', 'auth'], withApp });
  const support = (withApp = false) => person({ role: ['support_agent', 'auth'], withApp });
  async function post(path: string, body: object, token?: string) {
    const response = await fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, text, body: JSON.parse(text), cookie: response.headers.get('set-cookie') };
  }
  const login = async (who: { email: string }) => (await post('/auth/login', { email: who.email, password })).body;
  const send = (challenge: string) => post('/mfa/email-code', {}, challenge);
  const verify = (challenge: string, code: string) => post('/mfa/email-code/verify', { code }, challenge);
  const lastCode = () => /Your code is (\d{6})/.exec(sent[sent.length - 1].textContent)![1];
  const attempt = async (who: { email: string }) => { const { mfaChallengeToken } = await login(who); expect((await send(mfaChallengeToken)).status).toBe(200); return { challenge: mfaChallengeToken as string, code: lastCode() }; };
  const sessions = async (id: string) => (await sql('SELECT 1 FROM refresh_tokens WHERE user_id=$1', [id])).length;

  beforeAll(async () => {
    const url = new URL(process.env.PLAN0208_PG_URL!);
    if (url.hostname !== '127.0.0.1' || url.port !== '25468' || url.pathname !== '/plan0009_test' || url.username !== 'plan0009test') throw Error('Refusing non-disposable database');
    pool = new Pool({ connectionString: url.href, max: 12 }); db = drizzle(pool, { schema });
    hash = await argon2.hash(password, { type: argon2.argon2id, memoryCost: 1024, timeCost: 2 });
    jwt = new JwtService({});
    const tokens = new TokensService(db, jwt), email = new EmailService();
    (email as any).client = { transactionalEmails: { sendTransacEmail: async (message: any) => { if (!mailWorks) throw Error('provider down'); sent.push({ ...message, to: message.to[0].email }); return {}; } } };
    mfa = new MfaService(db, tokens);
    const module = await Test.createTestingModule({ controllers: [AuthController, MfaController], providers: [
      { provide: AuthService, useValue: new AuthService(db, tokens, email, jwt) }, { provide: AuthStaffGrants, useValue: new AuthStaffGrants(db) }, { provide: JwtService, useValue: jwt },
      { provide: MfaService, useValue: mfa }, { provide: EmailCodeService, useValue: new EmailCodeService(db, mfa, email, tokens) }] })
      .overrideGuard(ThrottlerGuard).useValue({ canActivate: () => true }).compile();
    app = module.createNestApplication({ logger: false });
    // Same options as main.ts.
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true, transformOptions: { enableImplicitConversion: true } }));
    await app.listen(0, '127.0.0.1'); base = await app.getUrl();
    for (const name of ['log', 'info', 'warn', 'error', 'debug'] as const) jest.spyOn(console, name).mockImplementation((...args: unknown[]) => { logs.push(args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ')); });
    for (const stream of [process.stdout, process.stderr]) { const write = stream.write.bind(stream); jest.spyOn(stream, 'write').mockImplementation(((chunk: any, ...rest: any[]) => { logs.push(String(chunk)); return (write as any)(chunk, ...rest); }) as any); }
    jest.spyOn(Date, 'now').mockImplementation(() => now);
  }, 60_000);
  beforeEach(() => { now += hour; mailWorks = true; sent.length = 0; logs.length = 0; });
  afterAll(async () => { jest.restoreAllMocks(); await app?.close(); await pool?.end(); });

  test('the migrated database has everything the Auth service requires', async () => {
    await require('@crimfig/database/schema').requireServiceSchema(db, 'auth');
  });

  test('staff with no authenticator sign in with the emailed code, once, and the code is only in the email', async () => {
    const who = await support(), start = await login(who);
    expect(start).toEqual({ requiresMfa: true, mfaChallengeToken: expect.any(String), signInMethods: ['email'] }); expect(await sessions(who.id)).toBe(0);
    const asked = await send(start.mfaChallengeToken), code = lastCode();
    expect(asked.body).toEqual({ sentTo: `${who.email[0]}•••@example.test`, resendInSeconds: 60 });
    expect(sent).toHaveLength(1); expect(sent[0].to).toBe(who.email); expect(sent[0].subject).not.toContain(code); expect(sent[0].textContent).toContain('10 minutes');
    const done = await verify(start.mfaChallengeToken, code);
    expect(done.status).toBe(200); expect(done.body.accessToken).toEqual(expect.any(String)); expect(done.cookie).toContain('crimfig_rt='); expect(done.cookie).toContain('HttpOnly');
    const again = await verify(start.mfaChallengeToken, code); expect(again.status).toBe(403); expect(again.body.code).toBe('CODE_REJECTED'); expect(await sessions(who.id)).toBe(1);
    // A finished attempt cannot be used to ask for another code.
    now += 2 * minute; expect((await send(start.mfaChallengeToken)).status).toBe(401);
    const saved = JSON.stringify(await sql('SELECT * FROM auth_sign_in_email_codes WHERE user_id=$1', [who.id])), out = logs.join('\n');
    expect(saved).not.toContain(`"${code}"`); expect(out).toContain('AUTH_LOGIN_EMAIL_CODE_SENT'); expect(out).toContain('AUTH_LOGIN_MFA_SUCCESS'); expect(out).toContain('EMAIL_CODE');
    for (const text of [asked.text, done.text.replace(done.body.accessToken, '').replace(done.body.refreshToken, '')]) expect(text).not.toContain(code);
    expect(new RegExp(`(?<![0-9a-f-])${code}(?![0-9a-f-])`).test(out)).toBe(false);
  });

  test('parallel use of one code starts one session', async () => {
    const who = await support(), { challenge, code } = await attempt(who);
    const results = await Promise.all([1, 2, 3].map(() => verify(challenge, code)));
    expect(results.map(r => r.status).sort()).toEqual([200, 403, 403]); expect(await sessions(who.id)).toBe(1);
  });

  test('a wrong code and an expired code are refused', async () => {
    const who = await support(), { challenge, code } = await attempt(who);
    expect((await verify(challenge, other(code))).body.code).toBe('CODE_REJECTED');
    for (const bad of ['', '12345', '1234567']) expect((await verify(challenge, bad)).status).toBe(400);
    now += 10 * minute + 1000; expect((await verify(challenge, code)).body.code).toBe('CODE_REJECTED');
    now += 6 * minute; expect((await verify(challenge, code)).status).toBe(401); expect(await sessions(who.id)).toBe(0);
  });

  test('five wrong codes stop the right one, app codes and new emails, for that account only', async () => {
    const who = await admin(true), bystander = await support(), a = await attempt(who), b = await attempt(bystander);
    for (let i = 0; i < 5; i++) expect((await verify(a.challenge, other(a.code))).status).toBe(403);
    now += minute;
    expect((await verify(a.challenge, a.code)).status).toBe(429); expect((await post('/mfa/verify', { code: totp(who.secret) }, a.challenge)).status).toBe(429); expect((await send(a.challenge)).status).toBe(429);
    expect((await verify(b.challenge, b.code)).status).toBe(200); expect(await sessions(who.id)).toBe(0);
  });

  test('resends wait a minute, replace the old code, and stop at five', async () => {
    const who = await support(), { challenge, code: first } = await attempt(who);
    expect((await send(challenge)).body.code).toBe('EMAIL_CODE_WAIT'); expect(sent).toHaveLength(1);
    now += minute; expect((await send(challenge)).status).toBe(200); const second = lastCode();
    if (second !== first) expect((await verify(challenge, first)).status).toBe(403);
    // The limit covers the account, so signing in again does not reset it.
    for (let i = 0; i < 3; i++) await attempt(who);
    const next = await login(who); expect((await send(next.mfaChallengeToken)).body.code).toBe('EMAIL_CODE_LIMIT'); expect(sent).toHaveLength(5);
    expect((await verify(challenge, second)).status).toBe(200);
  });

  test('a code from another sign-in attempt or another account is refused', async () => {
    const who = await support(), one = await attempt(who), two = await attempt(who), stranger = await attempt(await support());
    if (one.code !== two.code) { expect((await verify(two.challenge, one.code)).status).toBe(403); expect((await verify(one.challenge, two.code)).status).toBe(403); }
    if (stranger.code !== one.code) expect((await verify(one.challenge, stranger.code)).status).toBe(403);
    expect((await verify(two.challenge, two.code)).status).toBe(200);
  });

  test('accounts that are not staff see no change and cannot use email codes', async () => {
    const plain = await person(), direct = await login(plain); expect(direct.requiresMfa).toBe(false); expect(direct.accessToken).toEqual(expect.any(String));
    const enrolled = await person({ withApp: true }), start = await login(enrolled); expect(start.signInMethods).toEqual(['app']);
    expect((await send(start.mfaChallengeToken)).body.code).toBe('EMAIL_CODE_UNAVAILABLE'); expect((await verify(start.mfaChallengeToken, '123456')).body.code).toBe('EMAIL_CODE_UNAVAILABLE'); expect(sent).toHaveLength(0);
    expect((await post('/mfa/verify', { code: totp(enrolled.secret) }, start.mfaChallengeToken)).status).toBe(200);
  });

  test('losing the role or being suspended before entering the code stops the sign-in', async () => {
    const who = await support(), a = await attempt(who); await sql("UPDATE platform_user_role_grants SET state='revoked' WHERE user_id=$1", [who.id]);
    expect((await verify(a.challenge, a.code)).status).toBe(403);
    const gone = await support(), b = await attempt(gone); await sql("UPDATE users SET status='SUSPENDED' WHERE id=$1", [gone.id]);
    expect((await verify(b.challenge, b.code)).status).toBe(401); expect(await sessions(who.id) + await sessions(gone.id)).toBe(0);
  });

  test('staff in any app get a code, and a session token or missing token cannot ask for one', async () => {
    const [ads] = await sql("SELECT key FROM platform_roles WHERE 'ads'=ANY(scopes) AND key<>'super_admin' LIMIT 1");
    expect((await login(await person({ role: [ads.key, 'ads'] }))).signInMethods).toEqual(['email']);
    const { accessToken } = await login(await person()); expect((await send(accessToken)).status).toBe(401); expect((await post('/mfa/email-code', {})).status).toBe(401);
    // An attempt started before the release has no ID.
    const old = jwt.sign({ sub: (await support()).id, email: 'x@example.test', type: 'mfa_challenge' }, { secret: 'plan0208-test-secret', expiresIn: '5m' }); expect((await send(old)).status).toBe(401);
  });

  test('a code that could not be emailed is reported and cannot be used', async () => {
    const who = await support(), { mfaChallengeToken } = await login(who); mailWorks = false;
    const failed = await send(mfaChallengeToken); expect(failed.status).toBe(503); expect(failed.body.code).toBe('EMAIL_CODE_NOT_SENT');
    expect((await sql('SELECT superseded_at FROM auth_sign_in_email_codes WHERE user_id=$1', [who.id]))[0].superseded_at).not.toBeNull();
    mailWorks = true; now += minute; expect((await send(mfaChallengeToken)).status).toBe(200); expect((await verify(mfaChallengeToken, lastCode())).status).toBe(200);
  });

  test('app and backup codes still work, and neither kind is accepted in place of the other', async () => {
    const who = await admin(true), start = await login(who); expect(start.signInMethods).toEqual(['app', 'email']);
    expect((await post('/mfa/verify', { code: totp(who.secret) }, start.mfaChallengeToken)).status).toBe(200);
    now += minute; const a = await attempt(who);
    if (a.code !== totp(who.secret)) { expect((await post('/mfa/verify', { code: a.code }, a.challenge)).status).toBe(403); expect((await verify(a.challenge, totp(who.secret))).status).toBe(403); }
    expect((await post('/mfa/verify', { code: who.backup[0] }, a.challenge)).status).toBe(200); expect((await post('/mfa/verify', { code: who.backup[0] }, a.challenge)).status).toBe(403);
  });

  test('after an email sign-in, money, role and security actions still need the authenticator', async () => {
    const who = await admin(true), bare = await admin(), target = await person();
    const money = new ActionConfirmationService(mfa), access = new PlatformAccessService(db, mfa);
    const transfer = (code: string) => ({ requestId: randomUUID(), kind: 'reserve_transfer' as const, code, details: { fromReserve: 'platform_operating_reserve', toReserve: 'promotional_ad_reserve', amountCents: 1000, reason: 'Move funds' } as any });
    const grant = (code: string) => ({ requestId: randomUUID(), targetUserId: target.id, roleKey: 'support_agent', scope: 'auth', action: 'grant', reason: 'Joined support', grantExpiresAt: null, code }) as any;
    // One emailed code already used to sign in, and one still unused.
    const used = await attempt(who); expect((await verify(used.challenge, used.code)).status).toBe(200);
    const open = await attempt(who), b = await attempt(bare); expect((await verify(b.challenge, b.code)).status).toBe(200);
    now += minute;
    for (const code of [used.code, open.code].filter(code => code !== totp(who.secret))) {
      await expect(money.confirm(who.id, transfer(code))).rejects.toMatchObject({ response: { code: 'CODE_REJECTED' } });
      expect(await db.transaction((tx: any) => mfa.consumeFinancialTotp(tx, who.id, code, now))).toBe(false); // The withdrawal approval check.
      await expect(access.propose(who.id, grant(code))).rejects.toThrow('authenticator');
    }
    await expect(mfa.disableMfa(who.id, password, open.code)).rejects.toThrow('not accepted');
    await expect(money.confirm(bare.id, transfer(b.code))).rejects.toMatchObject({ response: { code: 'AUTHENTICATOR_REQUIRED' } });
    await expect(mfa.confirmAdminAction(bare.id, b.code, 0, async () => ({}))).rejects.toMatchObject({ response: { code: 'AUTHENTICATOR_REQUIRED' } }); // The approval computer check.
    await expect(access.propose(bare.id, grant(b.code))).rejects.toThrow('Enroll MFA');
    expect(await sql('SELECT 1 FROM admin_action_confirmations WHERE user_id=ANY($1)', [[who.id, bare.id]])).toHaveLength(0); expect((await mfa.getMfaStatus(who.id)).mfaEnabled).toBe(true);
    // The same person's authenticator code is accepted, so the refusals above are about the code.
    await expect(money.confirm(who.id, transfer(totp(who.secret)))).resolves.toHaveProperty('expiresAt');
  });
});
