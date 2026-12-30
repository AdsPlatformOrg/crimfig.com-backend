jest.mock('../../src/config/config', () => ({ config: { NODE_ENV: 'test', IS_PRODUCTION: false, ENCRYPTION: { KEY: 'ab'.repeat(32) }, APP: { AUTH_WEB_URL: 'https://auth.example.test', ADS_WEB_URL: 'https://ads.example.test' },
  JWT: { ACCESS_SECRET: 'plan0210-test-secret', ACCESS_EXPIRES_IN: '15m', REFRESH_EXPIRES_DAYS: 30 }, SECURITY: { PASSWORD_RESET_EXPIRES_IN: '15m' }, DEFAULTS: { LOCALE: 'en', COUNTRY: 'NG' }, EMAIL: { FROM: 'no-reply@example.test', FROM_NAME: 'CrimFig' } } }));
import { ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard } from '@nestjs/throttler';
import { randomUUID } from 'crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from '@crimfig/database/schema';
import { WalletService } from '../../../api/billing-api/src/modules/wallet/wallet.service';
import { JwtAuthGuard } from '../../src/guards/jwt-auth.guard';
import { AuthController } from '../../src/modules/auth/auth.controller';
import { AuthService } from '../../src/modules/auth/auth.service';
import { EmailService } from '../../src/modules/email/email.service';
import { SecurityEmailWorker } from '../../src/modules/email/security-email.worker';
import { AuthStaffGrants } from '../../src/security/auth-staff-grants';
jest.setTimeout(30_000);

// Opt-in only: scripts/plan0190-postgres-test.cjs --plan0210. Real migrations, routes and services on a disposable local database. Only the email and payment providers are fake.
(process.env.PLAN0210_PG_URL ? describe : describe.skip)('PLAN-0210 email confirmation on real PostgreSQL', () => {
  let pool: Pool, db: any, app: any, base: string, worker: SecurityEmailWorker, mailWorks = true;
  const jwt = new JwtService({}), secret = 'plan0210-test-secret';
  const sent: { to: string; subject: string; textContent: string; htmlContent: string }[] = [];
  const sql = async (text: string, values: unknown[] = []) => (await pool.query(text, values)).rows;
  const user = async (id: string) => (await sql('SELECT status, is_email_verified AS confirmed FROM users WHERE id=$1', [id]))[0];
  const queued = async (id: string) => (await sql("SELECT state, detail FROM security_email_outbox WHERE user_id=$1 AND kind='confirm_email' ORDER BY created_at", [id]));
  const age = (id: string, interval: string) => sql(`UPDATE security_email_outbox SET created_at=created_at-interval '${interval}' WHERE user_id=$1`, [id]);
  const lastToken = () => decodeURIComponent(/verify-email\?token=([^\s"]+)/.exec(sent[sent.length - 1].textContent)![1]);
  const link = (claims: object, expiresIn = '24h') => jwt.sign({ purpose: 'email_verify', ...claims }, { secret, expiresIn });
  async function person(status = 'PENDING_VERIFICATION', confirmed = false) {
    const id = randomUUID(), email = `${id}@example.test`;
    await sql('INSERT INTO users(id,email,status,is_email_verified) VALUES($1,$2,$3,$4)', [id, email, status, confirmed]);
    return { id, email };
  }
  async function call(method: string, path: string, body?: object, who?: string) {
    const response = await fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json', ...(who ? { 'x-test-user': who } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json() as any };
  }
  const confirm = (token: string) => call('GET', `/auth/verify-email?token=${encodeURIComponent(token)}`);
  const resend = (who: string) => call('POST', '/auth/resend-verification', undefined, who);

  beforeAll(async () => {
    const url = new URL(process.env.PLAN0210_PG_URL!);
    if (url.hostname !== '127.0.0.1' || url.port !== '25470' || url.pathname !== '/plan0009_test' || url.username !== 'plan0009test') throw Error('Refusing non-disposable database');
    pool = new Pool({ connectionString: url.href, max: 12 }); db = drizzle(pool, { schema });
    const email = new EmailService();
    (email as any).client = { transactionalEmails: { sendTransacEmail: async (message: any) => { if (!mailWorks) throw Error('provider down'); sent.push({ ...message, to: message.to[0].email }); return {}; } } };
    worker = new SecurityEmailWorker(db, email);
    const module = await Test.createTestingModule({ controllers: [AuthController], providers: [
      { provide: AuthService, useValue: new AuthService(db, {} as any, email, jwt) }, { provide: AuthStaffGrants, useValue: new AuthStaffGrants(db) }] })
      .overrideGuard(ThrottlerGuard).useValue({ canActivate: () => true })
      .overrideGuard(JwtAuthGuard).useValue({ canActivate: (context: any) => { const req = context.switchToHttp().getRequest(); req.user = { sub: req.headers['x-test-user'] }; return Boolean(req.user.sub); } }).compile();
    app = module.createNestApplication({ logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true, transformOptions: { enableImplicitConversion: true } }));
    await app.listen(0, '127.0.0.1'); base = await app.getUrl();
  }, 60_000);
  beforeEach(async () => { mailWorks = true; sent.length = 0; await sql("DELETE FROM security_email_outbox"); });
  afterAll(async () => { await app?.close(); await pool?.end(); });

  test('a forged, wrong-purpose, expired, changed-address or deleted-account link confirms nothing', async () => {
    const who = await person(), gone = await person('DELETED');
    for (const token of ['nonsense', jwt.sign({ sub: who.id, email: who.email, purpose: 'email_verify' }, { secret: 'other' }), link({ sub: who.id, email: who.email, purpose: 'password_reset' }),
      link({ sub: who.id, email: who.email }, '-1s'), link({ sub: who.id, email: 'old@example.test' }), link({ sub: gone.id, email: gone.email })]) expect((await confirm(token)).status).toBe(400);
    expect(await user(who.id)).toEqual({ status: 'PENDING_VERIFICATION', confirmed: false }); expect((await user(gone.id)).confirmed).toBe(false); expect(sent).toHaveLength(0);
  });

  test('sign-up emails a 24 hour link that is never saved, and the link confirms once', async () => {
    const email = `${randomUUID()}@example.test`, made = await call('POST', '/auth/signup', { email, password: 'Correct-horse-9' });
    expect(made.status).toBe(201); const id = made.body.userId;
    await worker.dispatch(); expect(sent).toHaveLength(1); expect(sent[0].to).toBe(email); expect(sent[0].textContent).toContain('24 hours');
    const token = lastToken(), claims: any = jwt.decode(token); expect(claims.exp - claims.iat).toBe(24 * 60 * 60);
    expect(await queued(id)).toEqual([{ state: 'sent', detail: {} }]);
    expect((await call('GET', '/auth/me', undefined, id)).body.emailVerified).toBe(false);
    const done = await confirm(token); expect(done.status).toBe(200); expect(JSON.stringify(done.body)).not.toMatch(/token/i);
    expect(await user(id)).toEqual({ status: 'ACTIVE', confirmed: true }); expect((await call('GET', '/auth/me', undefined, id)).body.emailVerified).toBe(true);
    expect((await confirm(token)).status).toBe(200); expect(sent.filter(mail => mail.to === email)).toHaveLength(2); // The link, then one welcome email.
  });

  test('confirming never lifts a suspension and sends no welcome email', async () => {
    const who = await person('SUSPENDED'); expect((await confirm(link({ sub: who.id, email: who.email }))).status).toBe(200);
    expect(await user(who.id)).toEqual({ status: 'SUSPENDED', confirmed: true }); expect(sent).toHaveLength(0);
  });

  test('a new link needs a sign-in, and is limited to one a minute and five an hour', async () => {
    const who = await person(), other = await person(); expect((await call('POST', '/auth/resend-verification')).status).toBe(403);
    const burst = await Promise.all(Array.from({ length: 6 }, () => resend(who.id)));
    expect(burst.filter(r => r.status === 200)).toHaveLength(1); expect(burst.filter(r => r.body.code === 'CONFIRM_EMAIL_WAIT')).toHaveLength(5); expect(await queued(who.id)).toHaveLength(1);
    for (let i = 0; i < 4; i++) { await age(who.id, '61 seconds'); expect((await resend(who.id)).status).toBe(200); }
    await age(who.id, '61 seconds'); const over = await resend(who.id); expect(over.status).toBe(429); expect(over.body.code).toBe('CONFIRM_EMAIL_LIMIT');
    expect((await resend(other.id)).status).toBe(200); await age(who.id, '1 hour'); expect((await resend(who.id)).status).toBe(200);
  });

  test('an expired link can send a new one to its own address without signing in; anything else cannot', async () => {
    const who = await person(), ask = (token: string) => call('POST', '/auth/resend-verification-link', { token });
    for (const token of ['nonsense', link({ sub: who.id, email: who.email, purpose: 'password_reset' }), jwt.sign({ sub: who.id, purpose: 'email_verify' }, { secret: 'other' })]) expect((await ask(token)).status).toBe(400);
    expect(await queued(who.id)).toHaveLength(0);
    const old = link({ sub: who.id, email: 'old@example.test' }, '-1s'); expect((await ask(old)).status).toBe(200); expect((await ask(old)).status).toBe(429);
    await worker.dispatch(); expect(sent.map(mail => mail.to)).toEqual([who.email]); expect((await confirm(lastToken())).status).toBe(200);
    expect((await ask(old)).body.code).toBe('EMAIL_ALREADY_CONFIRMED');
  });

  test('a provider outage keeps the email, and nothing is sent once the address is confirmed', async () => {
    const who = await person(); mailWorks = false; await resend(who.id); await worker.dispatch(); expect((await queued(who.id))[0].state).toBe('queued');
    mailWorks = true; await sql("UPDATE security_email_outbox SET next_attempt_at=now()"); await worker.dispatch(); expect(sent).toHaveLength(1); expect((await queued(who.id))[0].state).toBe('sent');
    const late = await person(); await resend(late.id); await sql('UPDATE users SET is_email_verified=true WHERE id=$1', [late.id]); await worker.dispatch();
    expect(sent).toHaveLength(1); expect((await queued(late.id))[0].state).toBe('sent');
  });

  test('money can be added only after confirming, and a refusal saves and charges nothing', async () => {
    const who = await person(), pay = jest.fn(async (input: any) => ({ reference: input.reference, authorization_url: 'https://checkout.paystack.com/fixture', access_code: 'fixture' }));
    const [rate] = await sql("INSERT INTO billing_exchange_rates(usd_to_ngn,source) VALUES(100,'exchangerate_api') RETURNING id");
    const wallet = new WalletService(db, { getUsdToNgnRate: async () => ({ rateId: rate.id, rate: 100 }), convertUsdCentsToNgn: async (cents: number) => ({ ngnKobo: cents * 100 }) } as any,
      { paymentDomain: () => 'test', assertFundingConfiguration: () => {}, initializeTransaction: pay } as any);
    const add = () => wallet.initializeFunding({ userId: who.id, userEmail: who.email, requestId: randomUUID(), amountUsd: 5 });
    await expect(add()).rejects.toMatchObject({ status: 403, response: { code: 'EMAIL_NOT_CONFIRMED', fundingOutcome: 'not_started' } });
    expect(pay).not.toHaveBeenCalled(); expect(await sql('SELECT 1 FROM billing_transactions WHERE user_id=$1', [who.id])).toHaveLength(0);
    await confirm(link({ sub: who.id, email: who.email })); expect(await add()).toMatchObject({ status: 'pending', checkoutReady: true }); expect(pay).toHaveBeenCalledTimes(1);
  });
});
