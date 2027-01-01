jest.mock('../../src/config/config', () => ({ config: { NODE_ENV: 'test', IS_PRODUCTION: false, ENCRYPTION: { KEY: 'ab'.repeat(32) }, APP: { AUTH_WEB_URL: 'https://auth.example.test', ADS_WEB_URL: 'https://ads.example.test' },
  JWT: { ACCESS_SECRET: 'plan0173-test-secret', ACCESS_EXPIRES_IN: '15m', REFRESH_EXPIRES_DAYS: 30 }, SECURITY: { PASSWORD_RESET_EXPIRES_IN: '15m' }, DEFAULTS: { LOCALE: 'en', COUNTRY: 'NG' }, EMAIL: { FROM: 'no-reply@example.test', FROM_NAME: 'CrimFig' },
  FINANCIAL_AUTH: {}, ACCOUNT_DELETION_ENABLED: false } }));
// The real library, loaded by Node because Jest cannot parse its ESM dependency.
jest.mock('otplib', () => jest.requireActual('node:module').Module._load(require.resolve('otplib'), module, false));
import { ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard } from '@nestjs/throttler';
import * as argon2 from 'argon2';
import { randomUUID } from 'crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from '@crimfig/database/schema';
import { AccountDeletionAdminController, AccountDeletionController } from '../../src/modules/account-deletion/account-deletion.controller';
import { AccountDeletionService } from '../../src/modules/account-deletion/account-deletion.service';
import { AuthService } from '../../src/modules/auth/auth.service';
import { EmailService } from '../../src/modules/email/email.service';
import { SecurityEmailWorker } from '../../src/modules/email/security-email.worker';
import { MfaService } from '../../src/modules/mfa/mfa.service';
import { AuthStaffGrants } from '../../src/security/auth-staff-grants';
import { JwtStrategy } from '../../src/strategies/jwt.strategy';
jest.setTimeout(30_000);

// Opt-in only: scripts/plan0190-postgres-test.cjs --plan0173. Real migrations, routes, sign-in check and services on a disposable local database. Only the email provider is fake.
(process.env.PLAN0173_PG_URL ? describe : describe.skip)('PLAN-0173 account deletion requests on real PostgreSQL', () => {
  const password = 'Correct-horse-9', secret = 'plan0173-test-secret', jwt = new JwtService({});
  let pool: Pool, db: any, app: any, base: string, worker: SecurityEmailWorker, auth: AuthService, service: AccountDeletionService, hash: string, ada: string, ben: string, sam: string;
  const sent: { to: string; subject: string; textContent: string }[] = [];
  const sql = async (text: string, values: unknown[] = []) => (await pool.query(text, values)).rows;
  const one = async (text: string, values: unknown[] = []) => (await sql(text, values))[0];
  const person = async (status = 'ACTIVE') => { const id = randomUUID(); await sql('INSERT INTO users(id,email,status,is_email_verified,password_hash) VALUES($1,$2,$3,true,$4)', [id, `${id}@example.test`, status, hash]); return id; };
  const staff = async (role: string) => { const id = await person(); await sql("INSERT INTO platform_user_role_grants(user_id,role_key,scope,state,valid_from,source) VALUES($1,$2,'auth','active',now()-interval '3 days','admin_management')", [id, role]); return id; };
  const token = (id: string) => jwt.sign({ sub: id, type: 'access' }, { secret, expiresIn: '5m' });
  const call = async (method: string, path: string, who?: string, body?: object) => {
    const response = await fetch(`${base}/auth/${path}`, { method, headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: `Bearer ${token(who)}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json() as any };
  };
  const ask = (who: string, extra: object = {}) => call('POST', 'account-deletion', who, { password, ...extra });
  const add = (who: string, userId: string, extra: object = {}) => call('POST', 'platform-access/deletions', who, { userId, source: 'email', receivedAt: new Date().toISOString(), ...extra });
  const decide = (who: string, id: string, decision: string, reason?: string) => call('POST', `platform-access/deletions/${id}/decision`, who, { decision, reason });
  const state = async (id: string) => (await one('SELECT state FROM account_deletion_cases WHERE id=$1', [id])).state;
  const cases = (id: string) => sql('SELECT * FROM account_deletion_cases WHERE user_id=$1 ORDER BY created_at', [id]);
  const codes = (response: any) => response.body.blockers?.map((row: any) => row.code);
  const ready = async () => { const who = await person(), made = await ask(who); expect(made.status).toBe(200); return { who, id: made.body.data.id as string }; };
  const wallet = (id: string, balance: number, locked = 0) => sql('INSERT INTO billing_wallets(user_id,balance_usd_cents,locked_usd_cents) VALUES($1,$2,$3) ON CONFLICT(user_id) DO UPDATE SET balance_usd_cents=$2,locked_usd_cents=$3', [id, balance, locked]);

  beforeAll(async () => {
    const url = new URL(process.env.PLAN0173_PG_URL!);
    if (url.hostname !== '127.0.0.1' || url.port !== '25483' || url.pathname !== '/plan0009_test' || url.username !== 'plan0009test') throw Error('Refusing non-disposable database');
    pool = new Pool({ connectionString: url.href, max: 12 }); db = drizzle(pool, { schema }); hash = await argon2.hash(password, { type: argon2.argon2id });
    const email = new EmailService(); (email as any).client = { transactionalEmails: { sendTransacEmail: async (message: any) => { sent.push({ ...message, to: message.to[0].email }); return {}; } } };
    worker = new SecurityEmailWorker(db, email); auth = new AuthService(db, {} as any, email, jwt);
    const mfa = new MfaService(db, {} as any);
    service = new AccountDeletionService(db, mfa, new AuthStaffGrants(db));
    const module = await Test.createTestingModule({ imports: [PassportModule.register({ defaultStrategy: 'jwt' })], controllers: [AccountDeletionController, AccountDeletionAdminController],
      providers: [JwtStrategy, { provide: 'DATABASE', useValue: db }, { provide: AccountDeletionService, useValue: service }] }).overrideGuard(ThrottlerGuard).useValue({ canActivate: () => true }).compile();
    app = module.createNestApplication({ logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true, transformOptions: { enableImplicitConversion: true } }));
    await app.listen(0, '127.0.0.1'); base = await app.getUrl();
    ada = await staff('super_admin'); ben = await staff('super_admin'); sam = await staff('support_agent');
  }, 60_000);
  beforeEach(async () => { sent.length = 0; await sql('DELETE FROM security_email_outbox'); });
  afterAll(async () => { await app?.close(); await pool?.end(); });

  test('asking twice, even at the same moment, makes one case and keeps the first date', async () => {
    const who = await person(), burst = await Promise.all(Array.from({ length: 5 }, () => ask(who)));
    expect(burst.map(r => r.status)).toEqual([200, 200, 200, 200, 200]); expect(new Set(burst.map(r => r.body.data.id)).size).toBe(1);
    const [row, ...others] = await cases(who); expect(others).toHaveLength(0); expect(row).toMatchObject({ state: 'to_review', source: 'profile', ownership: 'password' });
    expect(row.due_at.getTime() - row.received_at.getTime()).toBe(28 * 86_400_000);
    await ask(who); expect((await cases(who))[0].received_at).toEqual(row.received_at);
    await worker.dispatch(); expect(sent).toHaveLength(1); expect(sent[0].subject).toContain('We received your request'); expect(sent[0].textContent).toContain('https://auth.example.test/profile');
  });

  test('a wrong password, no sign-in and a closed account make no case', async () => {
    const who = await person(); const wrong = await call('POST', 'account-deletion', who, { password: 'nope' }); expect(wrong.status).toBe(403); expect(wrong.body.code).toBe('PASSWORD_REJECTED');
    expect((await call('POST', 'account-deletion', undefined, { password })).status).toBe(401); expect(await cases(who)).toHaveLength(0);
    for (const status of ['DELETED', 'SUSPENDED']) { const gone = await person(status); expect((await call('GET', 'account-deletion', gone)).status).toBe(401); expect((await ask(gone)).status).toBe(401); expect(await cases(gone)).toHaveLength(0); }
    expect((await call('GET', 'account-deletion', randomUUID())).status).toBe(401);
  });

  test('a token stops working the moment the account closes, and old reset links set no password', async () => {
    const who = await person(), held = token(who), get = () => fetch(`${base}/auth/account-deletion`, { headers: { Authorization: `Bearer ${held}` } });
    const reset = jwt.sign({ sub: who, email: `${who}@example.test`, purpose: 'password_reset' }, { secret, expiresIn: '5m' });
    expect((await get()).status).toBe(200); await sql("UPDATE users SET status='DELETED' WHERE id=$1", [who]); expect((await get()).status).toBe(401);
    await sql("DELETE FROM security_email_outbox"); // The database also records the status change; only the reset is under test here.
    await expect(auth.resetPassword({ token: reset, newPassword: 'Another-horse-9' } as any)).rejects.toMatchObject({ status: 400 });
    expect((await one('SELECT password_hash FROM users WHERE id=$1', [who])).password_hash).toBe(hash); expect(await sql('SELECT 1 FROM security_email_outbox WHERE user_id=$1', [who])).toHaveLength(0);
    await auth.forgotPassword({ email: `${who}@example.test` } as any); expect(sent).toHaveLength(0);
    const open = await person(); await auth.resetPassword({ token: jwt.sign({ sub: open, email: `${open}@example.test`, purpose: 'password_reset' }, { secret, expiresIn: '5m' }), newPassword: 'Another-horse-9' } as any);
    expect((await one('SELECT password_hash FROM users WHERE id=$1', [open])).password_hash).not.toBe(hash);
  });

  test('a request added by staff waits for the link sent to the address on the account', async () => {
    const who = await person(), arrived = new Date(Date.now() - 5 * 86_400_000).toISOString(), made = await add(sam, who, { receivedAt: arrived });
    expect(made.status).toBe(200); const id = made.body.data.id; expect(made.body.data).toMatchObject({ state: 'waiting_for_owner', joined: false });
    expect((await one('SELECT received_at FROM account_deletion_cases WHERE id=$1', [id])).received_at.toISOString()).toBe(arrived);
    expect((await add(sam, who)).body.data).toMatchObject({ id, joined: true });
    expect((await decide(ada, id, 'approve')).status).toBe(409);
    await worker.dispatch(); expect(sent).toHaveLength(1); expect(sent[0].to).toBe(`${who}@example.test`);
    const link = decodeURIComponent(/delete-account\?token=(\S+)/.exec(sent[0].textContent)![1]); expect(JSON.stringify(await sql('SELECT detail FROM security_email_outbox WHERE user_id=$1', [who]))).not.toContain(link);
    const claims = { sub: who, email: `${who}@example.test`, caseId: id, purpose: 'account_deletion' }, sign = (change: object, key = secret, expiresIn = '5m') => jwt.sign({ ...claims, ...change }, { secret: key, expiresIn });
    for (const bad of ['nonsense', sign({}, 'other'), sign({}, secret, '-1s'), sign({ purpose: 'email_verify' }), sign({ email: 'old@example.test' }), sign({ sub: ada }), sign({ caseId: randomUUID() })])
      expect((await call('POST', 'account-deletion/confirm', undefined, { token: bad })).status).toBe(400);
    expect(await state(id)).toBe('waiting_for_owner');
    for (let i = 0; i < 2; i++) expect((await call('POST', 'account-deletion/confirm', undefined, { token: link })).body.data).toEqual({ confirmed: true });
    expect((await cases(who))[0]).toMatchObject({ state: 'to_review', ownership: 'email_link' });
    await call('DELETE', 'account-deletion', who); expect((await call('POST', 'account-deletion/confirm', undefined, { token: link })).status).toBe(400); expect(await state(id)).toBe('cancelled');
  });

  test('staff can find an account by address, but not with a bad date, a stranger\'s ticket or an unknown address', async () => {
    const who = await person(), other = await person(), email = `${who}@EXAMPLE.test`;
    const [ticket] = await sql("INSERT INTO support_tickets(ticket_number,user_id,request_id,request_hash,category,subject) VALUES('#9001',$1,$2,'x','account','Delete') RETURNING id", [other, randomUUID()]);
    const at = new Date().toISOString(), post = (body: object) => call('POST', 'platform-access/deletions', sam, { source: 'ticket', receivedAt: at, ...body });
    for (const body of [{ email, receivedAt: new Date(Date.now() + 86_400_000).toISOString() }, { email, receivedAt: new Date(Date.now() - 61 * 86_400_000).toISOString() }, { email, ticketId: ticket.id }, {}]) expect((await post(body)).status).toBe(400);
    expect((await post({ email: 'nobody@example.test' })).status).toBe(404); expect(await cases(who)).toHaveLength(0);
    expect((await post({ ticketId: ticket.id })).status).toBe(200); expect(await cases(other)).toMatchObject([{ source: 'ticket', ticket_id: ticket.id, added_by: sam }]); expect((await post({ email })).status).toBe(200); expect(await cases(who)).toHaveLength(1);
  });

  test('people without the role see nothing, and support agents cannot decide', async () => {
    const { who, id } = await ready();
    for (const path of ['platform-access/deletions', `platform-access/deletions/${id}`]) { expect((await call('GET', path)).status).toBe(401); expect((await call('GET', path, who)).status).toBe(403); }
    expect((await add(who, who)).status).toBe(403); expect((await decide(who, id, 'approve')).status).toBe(403); expect((await decide(sam, id, 'approve')).status).toBe(403); expect((await decide(sam, id, 'refuse', 'Not theirs')).status).toBe(403);
    const seen = await call('GET', `platform-access/deletions/${id}`, sam); expect(seen.body.data).toMatchObject({ admin: false, preview: null, email: `${who}@example.test` });
    expect((await call('GET', `platform-access/deletions/${id}`, ada)).body.data.preview).toMatchObject({ deleted: { campaigns: 0 }, kept: { lockedRecord: 0 } });
    const listed = await call('GET', 'platform-access/deletions', sam); expect(listed.body.data.cases.map((row: any) => row.id)).toContain(id); expect(await state(id)).toBe('to_review');
  });

  test('two different people are needed, never the owner, and nothing is deleted while it is switched off', async () => {
    const own = (await ask(ada)).body.data.id; expect((await decide(ada, own, 'approve')).status).toBe(403); expect((await decide(ada, own, 'refuse', 'Changed my mind')).status).toBe(403); await call('DELETE', 'account-deletion', ada);
    const { who, id } = await ready(), confirm = (by: string) => call('POST', `platform-access/deletions/${id}/confirm`, by, { code: '123456' });
    expect((await confirm(ben)).status).toBe(409); expect((await decide(ada, id, 'approve')).body.data).toEqual({ id, state: 'approved_once' }); expect((await decide(ada, id, 'approve')).status).toBe(200); expect((await decide(ben, id, 'approve')).status).toBe(409);
    expect((await confirm(ada)).status).toBe(403); expect((await confirm(sam)).status).toBe(403); const off = await confirm(ben); expect(off.status).toBe(503); expect(off.body.code).toBe('DELETION_OFF');
    expect(await state(id)).toBe('approved_once'); expect((await one('SELECT status FROM users WHERE id=$1', [who])).status).toBe('ACTIVE'); expect(await sql('SELECT 1 FROM account_deletion_steps')).toHaveLength(0);
    expect((await call('DELETE', 'account-deletion', who)).body.data.state).toBe('cancelled');
  });

  test('one person with two admin accounts cannot approve twice', async () => {
    const twin = await staff('super_admin');
    for (const user of [ada, twin]) await sql("INSERT INTO auth_financial_identities(user_id,person_id,active,recovery_cleared_at) VALUES($1,'person-one',true,now()) ON CONFLICT(user_id) DO UPDATE SET person_id='person-one'", [user]);
    const { id } = await ready(); await decide(ada, id, 'approve'); expect((await call('POST', `platform-access/deletions/${id}/confirm`, twin, { code: '123456' })).status).toBe(403);
    const own = (await ask(twin)).body.data.id; expect((await decide(ada, own, 'approve')).status).toBe(403);
  });

  test('a refusal needs a reason, which the person is sent, and they can ask again', async () => {
    const { who, id } = await ready(); expect((await decide(ada, id, 'refuse')).status).toBe(400); expect((await decide(ada, id, 'refuse', '  a ')).status).toBe(400);
    await sql('DELETE FROM security_email_outbox'); expect((await decide(ada, id, 'refuse', 'You have a payment dispute')).status).toBe(200); expect((await decide(ada, id, 'refuse', 'You have a payment dispute')).status).toBe(200); expect((await decide(ben, id, 'approve')).status).toBe(409);
    await worker.dispatch(); expect(sent).toHaveLength(1); expect(sent[0].textContent).toContain('You have a payment dispute'); expect((await call('GET', 'account-deletion', who)).body.data.request).toMatchObject({ state: 'refused', reason: 'You have a payment dispute' });
    expect((await ask(who)).body.data.id).not.toBe(id); expect(await cases(who)).toHaveLength(2);
  });

  test('money stops approval; under $5 the person may agree to close anyway', async () => {
    const { who, id } = await ready();
    const blocked = async (...expected: string[]) => { const r = await decide(ada, id, 'approve'); expect(r.status).toBe(409); expect(codes(r)).toEqual(expected); expect(await state(id)).toBe('to_review'); };
    await wallet(who, 1200); await blocked('wallet_money'); await wallet(who, 0, 100); await blocked('wallet_money'); await wallet(who, 499); await blocked('small_balance');
    await ask(who, { smallBalanceAgreed: true }); await wallet(who, 500); await blocked('wallet_money'); await wallet(who, 499);
    await sql("INSERT INTO billing_transactions(user_id,type,status,amount_usd_cents) VALUES($1,'wallet_fund','pending',500)", [who]); await blocked('open_deposit');
    await sql("UPDATE billing_transactions SET created_at=now()-interval '4 days' WHERE user_id=$1", [who]);
    await sql("INSERT INTO billing_transactions(user_id,type,status,amount_usd_cents) VALUES($1,'wallet_withdraw','pending',700)", [who]); await blocked('open_withdrawal');
    await sql("UPDATE billing_transactions SET status='failed' WHERE user_id=$1 AND type='wallet_withdraw'", [who]); expect((await decide(ada, id, 'approve')).status).toBe(200);
  });

  test('a running campaign, campaign money, an open dispute, a penalty, a subscription, a staff role and a shared organization each stop approval', async () => {
    const blockedBy = async (code: string, block: (who: string) => Promise<unknown>) => { const { who, id } = await ready(); await block(who); const r = await decide(ben, id, 'approve'); expect({ code, status: r.status, found: codes(r) }).toEqual({ code, status: 409, found: [code] });
      expect((await call('GET', 'account-deletion', who)).body.data.blockers.map((row: any) => row.code)).toEqual([code]); };
    const campaign = async (who: string, status: string) => (await one("INSERT INTO ads_campaigns(advertiser_id,title,status,budget_usd_cents,remaining_budget_usd_cents) VALUES($1,'Campaign',$2,1000,1000) RETURNING id", [who, status])).id;
    const publisher = async (who: string) => (await one("INSERT INTO ads_promoters(user_id,type) VALUES($1,'WEBSITE') RETURNING id", [who])).id;
    for (const status of ['active', 'paused', 'under_review']) await blockedBy('campaign_running', who => campaign(who, status));
    await blockedBy('campaign_money', async who => sql("INSERT INTO ads_campaign_escrows(campaign_id,user_id,allocated_usd_cents,consumed_usd_cents) VALUES($1,$2,1000,400)", [await campaign(who, 'completed'), who]));
    await blockedBy('unsettled_ads', async who => sql("INSERT INTO ads_opportunity_reservations(opportunity_id,campaign_id,state,expires_at) VALUES($1,$2,'CLAIMED',now()-interval '1 day')", [randomUUID(), await campaign(who, 'completed')]));
    await blockedBy('open_dispute', who => sql("INSERT INTO ads_disputes(opened_by,role,period_from,period_to,reason,details) VALUES($1,'advertiser',now(),now(),'r','d')", [who]));
    await blockedBy('penalty', async who => sql("INSERT INTO ads_promoter_penalties(promoter_id,audit_level,penalty_amount_usd_cents,reason_code) VALUES($1,'manual',300,'x')", [await publisher(who)]));
    await blockedBy('legal_hold', async who => sql("INSERT INTO ads_retention_holds(campaign_id,actor_id,request_id,reason) VALUES($1,$2,$3,'Court')", [await campaign(who, 'completed'), ada, randomUUID()]));
    await blockedBy('subscription', who => sql("INSERT INTO billing_subscriptions(user_id,app_slug,status,price_usd_cents,current_period_start,current_period_end,next_billing_date) VALUES($1,'reels','active',100,now(),now(),now())", [who]));
    await blockedBy('staff_role', who => sql("INSERT INTO platform_user_role_grants(user_id,role_key,scope,state,source) VALUES($1,'support_agent','auth','active','admin_management')", [who]));
    await blockedBy('sole_owner', async who => { const org = (await one("INSERT INTO organizations(name,slug,status) VALUES('Org',$1,'ACTIVE') RETURNING id", [randomUUID()])).id;
      await sql("INSERT INTO organization_members(organization_id,user_id,role,status) VALUES($1,$2,'OWNER','ACTIVE'),($1,$3,'MEMBER','ACTIVE')", [org, who, ben]); });
    const { who, id } = await ready(); await campaign(who, 'draft'); await campaign(who, 'trash'); expect((await decide(ben, id, 'approve')).status).toBe(200);
  });

  test('admins are emailed once, 7 days before the deadline', async () => {
    const who = await person(), made = await add(sam, who, { receivedAt: new Date(Date.now() - 20 * 86_400_000).toISOString() }), id = made.body.data.id; await sql('DELETE FROM security_email_outbox');
    expect(await service.remind()).toBe(0); await add(sam, await person(), { receivedAt: new Date(Date.now() - 22 * 86_400_000).toISOString() });
    await sql('DELETE FROM security_email_outbox'); expect(await service.remind()).toBe(1); expect(await service.remind()).toBe(0);
    const told = (await sql("SELECT user_id FROM security_email_outbox WHERE kind='deletion_due'")).map(row => row.user_id); expect(told).toEqual(expect.arrayContaining([ada, ben])); expect(told).not.toContain(sam); expect(await state(id)).toBe('waiting_for_owner');
  });

  test('the database itself refuses a changed date, a removed case, one admin twice and a reopened case', async () => {
    const { who, id } = await ready(), set = (change: string) => sql(`UPDATE account_deletion_cases SET ${change} WHERE id='${id}'`);
    await expect(set("due_at=due_at+interval '9 days'")).rejects.toThrow('cannot change'); await expect(set(`user_id='${ada}'`)).rejects.toThrow('cannot change'); await expect(sql('DELETE FROM account_deletion_cases WHERE id=$1', [id])).rejects.toThrow('cannot be removed');
    await expect(set(`state='deleting',first_admin='${ada}',second_admin='${ben}'`)).rejects.toThrow('cannot move that way'); await set(`state='approved_once',first_admin='${ada}'`);
    await expect(set(`state='deleting',second_admin='${ada}'`)).rejects.toThrow('violates check'); await expect(set(`first_admin='${who}'`)).rejects.toThrow('violates check');
    await set("state='cancelled',finished_at=now()"); await expect(set("state='to_review',finished_at=NULL")).rejects.toThrow('finished'); await expect(sql('DELETE FROM users WHERE id=$1', [who])).rejects.toThrow('violates foreign key');
  });
});
