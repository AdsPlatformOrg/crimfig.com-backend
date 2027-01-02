jest.mock('../../src/config/config', () => ({ config: { NODE_ENV: 'test', IS_PRODUCTION: false, ENCRYPTION: { KEY: 'ab'.repeat(32) }, APP: { AUTH_WEB_URL: 'https://auth.example.test', ADS_WEB_URL: 'https://ads.example.test' },
  JWT: { ACCESS_SECRET: 'plan0233-test-secret', ACCESS_EXPIRES_IN: '15m', REFRESH_EXPIRES_DAYS: 30 }, SECURITY: {}, DEFAULTS: { LOCALE: 'en', COUNTRY: 'NG' }, EMAIL: { FROM: 'no-reply@example.test', FROM_NAME: 'CrimFig' },
  MAILCHIMP: {} } }));
import { ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard } from '@nestjs/throttler';
import { createHash, createHmac, randomUUID } from 'crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from '@crimfig/database/schema';
import { config } from '../../src/config/config';
import { JwtAuthGuard } from '../../src/guards/jwt-auth.guard';
import { AUTH_DELETION_STEPS } from '../../src/modules/account-deletion/deletion-auth-steps';
import { AuthController } from '../../src/modules/auth/auth.controller';
import { AuthService } from '../../src/modules/auth/auth.service';
import { EmailNewsController, MailchimpEventsController } from '../../src/modules/email-news/email-news.controller';
import { copyUnsubscribes, sendWaitingChoices } from '../../src/modules/email-news/email-news.store';
import { EmailService } from '../../src/modules/email/email.service';
import { AuthStaffGrants } from '../../src/security/auth-staff-grants';
jest.setTimeout(30_000);

// Opt-in only: scripts/plan0190-postgres-test.cjs --plan0233. Real migrations, routes and steps on a disposable local database. Mailchimp is a fake that can fail.
(process.env.PLAN0233_PG_URL ? describe : describe.skip)('PLAN-0233 CRIMFIG news choices on real PostgreSQL', () => {
  let pool: Pool, db: any, app: any, base: string;
  const real = global.fetch, settings = (config as any).MAILCHIMP as Record<string, string | undefined>;
  const asked: { id: string; method: string; status?: string; gone: boolean }[] = []; let down = false, left: { email_address: string; last_changed: string }[] = [], duringSend: (() => Promise<unknown>) | null = null;
  const sql = async (text: string, values: unknown[] = []) => (await pool.query(text, values)).rows;
  const one = async (text: string, values: unknown[] = []) => (await sql(text, values))[0];
  const idOf = (email: string) => createHash('md5').update(email).digest('hex');
  async function person({ confirmed = true, status = 'ACTIVE', name = null as string | null } = {}) {
    const email = `${randomUUID()}@example.test`, { id } = await one('INSERT INTO users(email,status,is_email_verified) VALUES($1,$2,$3) RETURNING id', [email, status, confirmed]);
    await sql('INSERT INTO individual_profiles(user_id,full_name) VALUES($1,$2)', [id, name]); return { id, email };
  }
  async function call(method: string, path: string, body?: unknown, who?: string, headers: Record<string, string> = {}) {
    const response = await real(`${base}/auth/${path}`, { method, headers: { 'Content-Type': 'application/json', ...(who ? { 'x-test-user': who } : {}), ...headers }, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as any };
  }
  const choose = (who: string, wants: unknown) => call('PUT', 'email-news', { wants }, who);
  const row = (id: string) => one('SELECT wants,sync_needed,in_mailchimp,attempts,last_error_code FROM email_news_choices WHERE user_id=$1', [id]);
  const sources = async (id: string) => (await sql('SELECT source,wants FROM email_news_history WHERE user_id=$1 ORDER BY changed_at', [id])).map(r => `${r.source}:${r.wants}`);
  const send = async () => { await sql("UPDATE email_news_choices SET next_attempt_at=now()-interval '1 second'"); return sendWaitingChoices(db); };
  const event = (email: string, { secret = 'hook', time = Math.floor(Date.now() / 1000), fired = new Date(Date.now() + 2000), list = 'list1', type = 'unsubscribe' } = {}) => {
    const body = new URLSearchParams({ type, fired_at: fired.toISOString().slice(0, 19).replace('T', ' '), 'data[email]': email, 'data[list_id]': list, 'data[reason]': 'manual' }).toString();
    return call('POST', 'mailchimp/events', body, undefined, { 'Content-Type': 'application/x-www-form-urlencoded', 'x-mailchimp-signature': `t=${time},v1=${createHmac('sha256', secret).update(`${time}.${body}`).digest('hex')}` });
  };

  beforeAll(async () => {
    const url = new URL(process.env.PLAN0233_PG_URL!);
    if (url.hostname !== '127.0.0.1' || url.port !== '25488' || url.pathname !== '/plan0009_test' || url.username !== 'plan0009test') throw Error('Refusing non-disposable database');
    pool = new Pool({ connectionString: url.href, max: 12 }); db = drizzle(pool, { schema });
    global.fetch = (async (url: string, init: any) => {
      if (!String(url).startsWith('https://us9.api.mailchimp.com/')) throw Error('Unexpected request');
      await duringSend?.(); if (down) throw Error('down');
      if (init.method === 'GET') return new Response(JSON.stringify({ members: left }), { status: 200 });
      const gone = /delete-permanent$/.test(url); asked.push({ id: /members\/([0-9a-f]{32})/.exec(url)![1], method: init.method, status: init.body && JSON.parse(init.body).status, gone });
      return new Response(gone ? null : '{}', { status: gone ? 204 : 200 });
    }) as any;
    const email = new EmailService(), module = await Test.createTestingModule({ controllers: [AuthController, EmailNewsController, MailchimpEventsController], providers: [{ provide: 'DATABASE', useValue: db },
      { provide: AuthService, useValue: new AuthService(db, {} as any, email, new JwtService({})) }, { provide: AuthStaffGrants, useValue: new AuthStaffGrants(db) }] })
      .overrideGuard(ThrottlerGuard).useValue({ canActivate: () => true })
      .overrideGuard(JwtAuthGuard).useValue({ canActivate: (context: any) => { const req = context.switchToHttp().getRequest(); req.user = { sub: req.headers['x-test-user'] }; return Boolean(req.user.sub); } }).compile();
    app = module.createNestApplication({ logger: false, rawBody: true });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true, transformOptions: { enableImplicitConversion: true } }));
    await app.listen(0, '127.0.0.1'); base = await app.getUrl();
  }, 60_000);
  beforeEach(async () => { asked.length = 0; down = false; left = []; duringSend = null; for (const key of Object.keys(settings)) delete settings[key]; Object.assign(settings, { API_KEY: 'fake-us9', AUDIENCE_ID: 'list1', WEBHOOK_SECRET: 'hook' }); await sql('DELETE FROM email_news_choices'); });
  afterAll(async () => { global.fetch = real; await app?.close(); await pool?.end(); });

  test('sign-up saves the answer, and no answer means no', async () => {
    const join = async (extra: object) => { const email = `${randomUUID()}@example.test`; return { email, made: await call('POST', 'signup', { email, password: 'Correct-horse-9', ...extra }) }; };
    const yes = await join({ emailNews: true }), no = await join({ emailNews: false }), none = await join({}), odd = await join({ emailNews: 'false' });
    expect([yes, no, none, odd].map(x => x.made.status)).toEqual([201, 201, 201, 400]);
    expect(await sources(yes.made.body.userId)).toEqual(['signup:true']); expect(await sources(no.made.body.userId)).toEqual(['signup:false']); expect(await row(none.made.body.userId)).toBeUndefined();
    expect((await call('GET', 'email-news', undefined, none.made.body.userId)).body.data).toEqual({ wants: false, emailConfirmed: false });
    expect((await call('GET', 'email-news', undefined, yes.made.body.userId)).body.data).toEqual({ wants: true, emailConfirmed: false });
    await send(); expect(asked).toEqual([]);
    await sql("UPDATE users SET is_email_verified=true,status='ACTIVE' WHERE id=$1", [yes.made.body.userId]);
    await send(); await send(); expect(asked).toEqual([{ id: idOf(yes.email), method: 'PUT', status: 'subscribed', gone: false }]);
  });
  test('each person changes only their own choice, and nobody can without signing in', async () => {
    const ada = await person(), ben = await person();
    expect((await call('PUT', 'email-news', { wants: true })).status).toBe(403); expect((await choose(ada.id, 'true')).status).toBe(400);
    expect((await call('PUT', 'email-news', { wants: true, userId: ben.id }, ada.id)).status).toBe(400); expect(await row(ben.id)).toBeUndefined();
    expect((await choose(ada.id, true)).body.data).toEqual({ wants: true, emailConfirmed: true }); await choose(ada.id, true);
    expect(await sources(ada.id)).toEqual(['settings:true']); expect(await row(ben.id)).toBeUndefined();
  });
  test('with no key the choice is saved, nothing is sent and nothing is an error', async () => {
    delete settings.API_KEY; const ada = await person(); await choose(ada.id, true);
    expect(await send()).toBe(0); expect(asked).toEqual([]); expect(await row(ada.id)).toMatchObject({ wants: true, sync_needed: true, attempts: 0, last_error_code: null });
  });
  test('the first live check reaches one address only', async () => {
    const ada = await person(), ben = await person(); settings.ONLY_EMAIL = ada.email; await choose(ada.id, true); await choose(ben.id, true);
    await send(); expect(asked.map(a => a.id)).toEqual([idOf(ada.email)]); delete settings.ONLY_EMAIL; await send(); expect(asked.map(a => a.id)).toEqual([idOf(ada.email), idOf(ben.email)]);
  });
  test('a failure is kept and sent later, once, even with two servers', async () => {
    const ada = await person(); await choose(ada.id, true); down = true; await send();
    expect(await row(ada.id)).toMatchObject({ sync_needed: true, attempts: 1, last_error_code: 'MAILCHIMP_UNREACHABLE' }); expect(await sendWaitingChoices(db)).toBe(0);
    down = false; await sql("UPDATE email_news_choices SET next_attempt_at=now()-interval '1 second'"); await Promise.all([sendWaitingChoices(db), sendWaitingChoices(db)]);
    expect(asked).toHaveLength(1); expect(await row(ada.id)).toMatchObject({ sync_needed: false, attempts: 0, last_error_code: null });
  });
  test('a choice changed while sending is not lost', async () => {
    const ada = await person(); await choose(ada.id, true); duringSend = async () => { duringSend = null; await choose(ada.id, false); };
    await send(); expect(await row(ada.id)).toMatchObject({ wants: false, sync_needed: true }); await send(); expect(asked.map(a => a.status)).toEqual(['subscribed', 'unsubscribed']);
  });
  test('a no that was never sent is not sent', async () => {
    const ada = await person(); await choose(ada.id, true); await choose(ada.id, false); await send(); expect(asked).toEqual([]); expect(await row(ada.id)).toMatchObject({ sync_needed: false, in_mailchimp: false });
  });
  test('suspended and deleted accounts are not added', async () => {
    const sam = await person({ status: 'SUSPENDED' }), gone = await person({ status: 'DELETED' }); await choose(sam.id, true); expect((await choose(gone.id, true)).status).toBe(404); await send(); expect(asked).toEqual([]);
  });
  test('only a signed, recent unsubscribe from our list turns the choice off, and a repeat does nothing', async () => {
    const ada = await person(); await choose(ada.id, true); await send(); const now = Math.floor(Date.now() / 1000);
    for (const bad of [{ secret: 'other' }, { time: now - 400 }]) expect((await event(ada.email, bad)).status).toBe(401);
    for (const other of [{ list: 'list2' }, { type: 'subscribe' }, { fired: new Date(Date.now() - 86_400_000) }]) expect((await event(ada.email, other)).status).toBe(200);
    expect((await event('nobody@example.test')).status).toBe(200); expect((await row(ada.id)).wants).toBe(true);
    expect((await event(ada.email.toUpperCase())).status).toBe(200); await event(ada.email); expect(await row(ada.id)).toMatchObject({ wants: false, sync_needed: false });
    expect(await sources(ada.id)).toEqual(['settings:true', 'mailchimp:false']); await send(); expect(asked).toHaveLength(1);
  });
  test('the unsubscribe check turns the choice off once, even on two servers, and leaves everyone else alone', async () => {
    const ada = await person(), ben = await person(), cat = await person(); for (const who of [ada, ben, cat]) await choose(who.id, true); await send(); asked.length = 0;
    const at = (ms: number) => new Date(Date.now() + ms).toISOString(), check = () => copyUnsubscribes(db, new Date(Date.now() - 86_400_000));
    left = [{ email_address: ada.email.toUpperCase(), last_changed: at(2000) }, { email_address: cat.email, last_changed: at(-3_600_000) }, { email_address: 'nobody@example.test', last_changed: at(0) }];
    down = true; await expect(check()).rejects.toMatchObject({ code: 'MAILCHIMP_UNREACHABLE' }); expect((await row(ada.id)).wants).toBe(true); down = false;
    expect((await Promise.all([check(), check()])).reduce((a, b) => a + b)).toBe(1); expect(await check()).toBe(0);
    expect(await row(ada.id)).toMatchObject({ wants: false, sync_needed: false }); expect(await sources(ada.id)).toEqual(['settings:true', 'mailchimp:false']);
    // Cat said yes again after an older unsubscribe, so it stays yes.
    for (const who of [ben, cat]) expect((await row(who.id)).wants).toBe(true); await send(); expect(asked).toEqual([]);
  });
  test('deleting an account removes the person from Mailchimp first, and waits if it cannot', async () => {
    const admins = [await person(), await person()];
    const close = async (id: string) => { await sql("UPDATE users SET status='DELETED' WHERE id=$1", [id]); return (await one(`INSERT INTO account_deletion_cases(user_id,source,state,ownership,owner_confirmed_at,due_at,first_admin,first_decided_at,second_admin,second_decided_at)
      VALUES($1,'profile','deleting','password',now(),now()+interval '30 days',$2,now(),$3,now()) RETURNING id`, [id, admins[0].id, admins[1].id])).id as string; };
    const ada = await person(), ben = await person(); await choose(ada.id, true); await send(); asked.length = 0; await choose(ben.id, false);
    const job = { db, caseId: await close(ada.id), userId: ada.id };
    down = true; await expect(AUTH_DELETION_STEPS.newsletter(job)).rejects.toMatchObject({ code: 'MAILCHIMP_NOT_CONFIRMED' }); expect(await row(ada.id)).toBeDefined();
    down = false; await AUTH_DELETION_STEPS.newsletter(job); await AUTH_DELETION_STEPS.newsletter(job);
    expect(asked).toEqual([{ id: idOf(ada.email), method: 'POST', status: undefined, gone: true }]); expect(await row(ada.id)).toBeUndefined(); expect(await sources(ada.id)).toEqual([]);
    delete settings.API_KEY; await AUTH_DELETION_STEPS.newsletter({ db, caseId: await close(ben.id), userId: ben.id }); expect(await row(ben.id)).toBeUndefined(); expect(asked).toHaveLength(1);
  });
});
