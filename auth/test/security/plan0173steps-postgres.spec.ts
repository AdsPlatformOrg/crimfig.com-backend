jest.mock('../../src/config/config', () => ({ config: { NODE_ENV: 'test', IS_PRODUCTION: false, ENCRYPTION: { KEY: 'ab'.repeat(32) }, APP: { AUTH_WEB_URL: 'https://auth.example.test', ADS_WEB_URL: 'https://ads.example.test' },
  JWT: { ACCESS_SECRET: 'plan0173-test-secret', ACCESS_EXPIRES_IN: '15m', REFRESH_EXPIRES_DAYS: 30 }, SECURITY: { PASSWORD_RESET_EXPIRES_IN: '15m' }, DEFAULTS: { LOCALE: 'en', COUNTRY: 'NG' }, EMAIL: { FROM: 'no-reply@example.test', FROM_NAME: 'CrimFig' },
  FINANCIAL_AUTH: {}, ACCOUNT_DELETION_ENABLED: true } }));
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
import { adsDeletionSteps } from '../../../api/ads-api/src/modules/account-deletion/deletion-ads-steps';
import { billingDeletionSteps } from '../../../api/billing-api/src/modules/account-deletion/deletion-billing-steps';
import { AccountDeletionAdminController, AccountDeletionController } from '../../src/modules/account-deletion/account-deletion.controller';
import { AccountDeletionService } from '../../src/modules/account-deletion/account-deletion.service';
import { AUTH_DELETION_STEPS } from '../../src/modules/account-deletion/deletion-auth-steps';
import { AuthService } from '../../src/modules/auth/auth.service';
import { EmailService } from '../../src/modules/email/email.service';
import { SecurityEmailWorker } from '../../src/modules/email/security-email.worker';
import { MfaService } from '../../src/modules/mfa/mfa.service';
import { AuthStaffGrants } from '../../src/security/auth-staff-grants';
import { JwtStrategy } from '../../src/strategies/jwt.strategy';
import { DELETION_TABLES, NOT_HERE_YET } from './account-deletion-tables';
const { generateSecret, generateSync } = require('otplib');
jest.setTimeout(30_000);

// Opt-in only: scripts/plan0190-postgres-test.cjs --plan0173steps. Real migrations, routes and steps on a disposable local database. Paystack, file storage and the email provider are fakes that can fail.
(process.env.PLAN0173STEPS_PG_URL ? describe : describe.skip)('PLAN-0173 deleting an account on real PostgreSQL', () => {
  const password = 'Correct-horse-9', secret = 'plan0173-test-secret', jwt = new JwtService({});
  let pool: Pool, db: any, app: any, base: string, emails: SecurityEmailWorker, auth: AuthService, mfa: MfaService, hash: string, ada: string, ben: string, sam: string, paystackDown = false, storageDown = false;
  const sent: { to: string; subject: string; textContent: string }[] = [], cardsOff: string[] = [], filesGone: string[] = [], secrets = new Map<string, string>();
  const sql = async (text: string, values: unknown[] = []) => (await pool.query(text, values)).rows;
  const one = async (text: string, values: unknown[] = []) => (await sql(text, values))[0];
  const person = async (email = `${randomUUID()}@example.test`) => (await one("INSERT INTO users(email,status,is_email_verified,password_hash) VALUES($1,'ACTIVE',true,$2) RETURNING id", [email, hash])).id as string;
  const staff = async (role: string) => { const id = await person(); await sql("INSERT INTO platform_user_role_grants(user_id,role_key,scope,state,valid_from,source) VALUES($1,$2,'auth','active',now()-interval '3 days','admin_management')", [id, role]); return id; };
  const authenticator = async (id: string, age = '3 days') => { const value = generateSecret(); secrets.set(id, value); await sql("UPDATE users SET mfa_enabled=true WHERE id=$1", [id]);
    await sql(`INSERT INTO mfa_devices(user_id,type,secret_or_public_key,is_verified,is_primary,confirmed_at) VALUES($1,'TOTP',$2,true,true,now()-interval '${age}')`, [id, (mfa as any).encryptSecret(value)]); };
  const code = (id: string) => generateSync({ secret: secrets.get(id), epoch: Math.floor(Date.now() / 1000), period: 30, digits: 6 });
  const token = (id: string) => jwt.sign({ sub: id, type: 'access' }, { secret, expiresIn: '5m' });
  const call = async (method: string, path: string, who?: string, body?: object) => {
    const response = await fetch(`${base}/auth/${path}`, { method, headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: `Bearer ${token(who)}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json() as any };
  };
  const admin = (path: string, who: string, body: object = {}) => call('POST', `platform-access/deletions/${path}`, who, body);
  /** Every test needs its own code, because a code works once. */
  const freshCode = async () => { await sql('DELETE FROM auth_financial_totp_uses'); await sql('DELETE FROM auth_mfa_attempts'); return code(ben); };
  const approved = async (who: string) => { const made = await call('POST', 'account-deletion', who, { password, smallBalanceAgreed: true }); expect(made.status).toBe(200); const id = made.body.data.id as string; expect((await admin(`${id}/decision`, ada, { decision: 'approve' })).status).toBe(200); return id; };
  const close = async (who: string) => { const id = await approved(who), done = await admin(`${id}/confirm`, ben, { code: await freshCode() }); expect(done.body).toMatchObject({ data: { id, state: 'deleting' } }); return id; };
  const works = { auth: AUTH_DELETION_STEPS, billing: billingDeletionSteps(async card => { if (paystackDown) throw Error('down'); cardsOff.push(card); }), ads: adsDeletionSteps(async key => { if (storageDown) throw Error('down'); filesGone.push(key); }) };
  const run = async () => { await sql("UPDATE account_deletion_steps SET next_attempt_at=now()-interval '1 second' WHERE state='waiting' AND service<>'outside'"); for (const name of ['auth', 'billing', 'ads'] as const) await schema.runDeletionSteps(db, name, works[name]); };
  const tick = async (id: string) => { for (const step of ['email_sender', 'mailbox']) expect((await admin(`${id}/steps/${step}`, ada)).status).toBe(200); };
  const finish = async (id: string) => { await emails.dispatch(); await run(); await tick(id); await run(); };
  const waiting = async (id: string) => (await sql("SELECT step FROM account_deletion_steps WHERE case_id=$1 AND state='waiting' ORDER BY step", [id])).map(row => row.step);
  const state = async (id: string) => (await one('SELECT state FROM account_deletion_cases WHERE id=$1', [id])).state;
  const everyTable = async () => (await sql("SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p') AND NOT c.relispartition ORDER BY 1")).map(row => row.name as string);
  const find = async (word: string) => { const found: Record<string, number> = {}; for (const name of await everyTable()) { const { n } = await one(`SELECT count(*)::integer AS n FROM "${name}" t WHERE t::text ILIKE $1`, [`%${word}%`]); if (n) found[name] = n; } return found; };

  /** An account that used everything. Each personal field holds the word. */
  async function fullAccount(w: string) {
    const who = await person(`${w}@example.test`), put = async (table: string, row: Record<string, unknown>, back = 'id') => { const keys = Object.keys(row); return (await one(`INSERT INTO ${table}(${keys.join(',')}) VALUES(${keys.map((_, i) => `$${i + 1}`).join(',')}) RETURNING ${back}`, Object.values(row)))?.[back]; };
    const json = (value: object) => JSON.stringify(value), site = `https://${w}.test`, later = new Date(Date.now() + 86_400_000);
    await sql('UPDATE users SET phone=$2 WHERE id=$1', [who, `+${w.slice(0, 14)}`]);
    await put('individual_profiles', { user_id: who, full_name: `${w} Person`, display_name: w, bio: w, country: 'NG', avatar_url: site });
    const device = await put('mfa_devices', { user_id: who, type: 'TOTP', nickname: w, secret_or_public_key: w, is_verified: true, revoked_at: new Date() }); await put('auth_financial_totp_uses', { device_id: device, step: 1 }, 'device_id');
    const appId = (await one('SELECT id FROM apps LIMIT 1'))?.id ?? await put('apps', { client_id: 'plan0173', name: 'App', subdomain: 'app' });
    await put('refresh_tokens', { user_id: who, app_id: appId, token_hash: w, family_id: randomUUID(), device_fingerprint: w, expires_at: later }); await put('user_app_consents', { user_id: who, app_id: appId, terms_version_accepted: '1', ip_address: w.slice(0, 40), user_agent: w });
    await put('auth_mfa_resets', { user_id: who, state: 'rejected', expires_at: later, reason: w, decided_by: ada, decided_at: new Date() });
    await put('oauth_clients', { name: w, client_id: randomUUID(), client_secret_hash: w, redirect_uris: w, allowed_scopes: '[]', owner_user_id: who, website_url: site });
    const org = await put('organizations', { name: w, slug: w, status: 'ACTIVE', description: w, website: site }); await put('organization_members', { organization_id: org, user_id: who, role: 'OWNER', status: 'ACTIVE' });
    await put('audit_logs', { user_id: who, action: 'login', success: 'true', ip_address: w.slice(0, 40), user_agent: w, metadata: json({ email: w }), resource_id: who });
    const ticket = async (category: string) => { const id = await put('support_tickets', { ticket_number: `#${Math.random().toString().slice(2, 9)}`, user_id: who, request_id: randomUUID(), request_hash: 'x', category, subject: w }), message = await put('support_messages', { ticket_id: id, sender_id: who, body: w, request_id: randomUUID(), request_hash: 'x' });
      await put('support_ticket_audit', { ticket_id: id, actor_id: sam, action: 'reply', details: json({ w }) }); await put('support_staff_message_reads', { staff_id: sam, message_id: message }, 'staff_id'); await put('support_notification_outbox', { ticket_id: id, message_id: message, kind: 'staff', recipient_user_id: who }); return id; };
    await ticket('account'); const billingTicket = await ticket('billing');
    // Money: a deposit, a payout, a saved card, one bank we paid and one we did not.
    await put('billing_wallets', { user_id: who, balance_usd_cents: 120, locked_usd_cents: 0 }); const ref = `ref_${randomUUID().replaceAll('-', '')}`, out = `out_${randomUUID().replaceAll('-', '')}`.slice(0, 40);
    await put('billing_transactions', { user_id: who, type: 'wallet_fund', status: 'completed', amount_usd_cents: 5000, reference: ref, provider: 'paystack', ip_address: w.slice(0, 40), user_agent: w, metadata: json({ fundingVersion: 2, expectedEmail: w, initialization: { state: 'ready', checkoutUrl: site } }) });
    const payout = await put('billing_transactions', { user_id: who, type: 'wallet_withdraw', status: 'completed', amount_usd_cents: 4880, reference: out, provider: 'paystack' });
    await put('billing_provider_events', { provider: 'paystack', reference: `charge.success:${ref}`, event_type: 'charge.success', processed: true, raw_payload: json({ event: 'charge.success', data: { reference: ref, amount: 1, domain: 'test', ip_address: w, customer: { email: w, phone: w }, authorization: { authorization_code: w }, log: { w } } }) });
    await put('billing_provider_events', { provider: 'paystack', reference: `transfer.success:${out}`, event_type: 'transfer.success', processed: true, raw_payload: json({ event: 'transfer.success', data: { reference: out, recipient: { email: w, recipient_code: w, currency: 'NGN' } } }) });
    const bank = (number: string, name: string) => put('billing_bank_accounts', { user_id: who, bank_name: 'Bank', bank_code: '001', account_number: number, account_name: name, recipient_code: `RCP_${number}`, is_verified: true });
    const paid = await bank('0000000001', `${w} paid`); await bank('0000000002', `${w} unused`); const rate = await put('billing_exchange_rates', { usd_to_ngn: 1500, source: 'frankfurter' });
    await put('billing_withdrawal_requests', { user_id: who, amount_usd_cents: 4880, amount_ngn_kobo: 7320000, exchange_rate_id: rate, bank_account_id: paid, status: 'completed', transaction_id: payout, paystack_transfer_reference: out });
    for (const last4 of ['1111', '2222']) await put('billing_saved_cards', { user_id: who, provider: 'paystack', provider_token: `${w}_${last4}`, last4, exp_month: '1', exp_year: '2030', billing_email: w });
    // Advertiser.
    const file = async (name: string) => { const id = await put('ads_media_assets', { owner_id: who, storage_key: `${w}/${name}`, cdn_url: `${site}/${name}`, mime_type: 'image/png', bytes: 1, sha256: w.slice(0, 60), status: 'ready' }); await put('ads_media_asset_locations', { asset_id: id, provider: 'firebase', role: 'replica', bucket: 'b', storage_key: `${w}/${name}`, status: 'ready', bytes: 1 }); return id; };
    const picture = await file('one.png'); await file('two.png');
    const campaign = await put('ads_campaigns', { advertiser_id: who, title: w, description: w, status: 'completed', budget_usd_cents: 1000, remaining_budget_usd_cents: 0 }); await put('ads_campaign_escrows', { campaign_id: campaign, user_id: who, allocated_usd_cents: 1000, consumed_usd_cents: 1000, status: 'exhausted' });
    const stack = await put('ads_creative_stacks', { campaign_id: campaign, name: w, position: 1 }); const creative = await put('ads_creatives', { campaign_id: campaign, ad_stack_id: stack, headline: w, body_text: w, destination_url: site, image_url: site, media_asset_id: picture, rejection_reason: w });
    const submission = await put('ads_campaign_submissions', { campaign_id: campaign, actor_id: who, request_id: randomUUID(), content_revision: 1, fingerprint: 'f', snapshot: json({ w }), state: 'approved', snapshot_hash: 'kept-hash' });
    await put('ads_campaign_changes', { campaign_id: campaign, actor_id: who, request_id: randomUUID(), action: 'edit', prior_revision: 1, content_revision: 2, before_hash: 'b', after_hash: 'a', changed_fields: '[]', entity_ids: '[]', before_snapshot: json({ w }), after_snapshot: json({ w }), policy_version: '1' });
    await put('ads_campaign_mutations', { campaign_id: campaign, actor_id: who, request_id: randomUUID(), action: 'edit', fingerprint: 'f', result: json({ w }) });
    await put('ads_moderation_decisions', { target_type: 'campaign', target_id: campaign, reviewer_id: ada, decision: 'approved', note: w, advertiser_note: w, internal_note: w, submission_id: submission });
    await put('ads_conversions', { advertiser_id: who, campaign_id: campaign, event: 'purchase', order_id: w, source: 's2s', metadata: w, occurred_at: new Date() });
    await put('ads_advertiser_api_keys', { advertiser_id: who, name: w, prefix: 'cf', key_hash: w, scopes: '[]' }); await put('ads_user_table_preferences', { user_id: who, table_name: w, columns_config: '[]' });
    await put('security_email_outbox', { event_key: `review-requested:${randomUUID()}`, kind: 'review_requested', user_id: ada, detail: json({ campaignId: campaign, title: w }), state: 'sent' });
    // Publisher.
    const promoter = await put('ads_promoters', { user_id: who, type: 'WEBSITE', display_name: w, bio: w }); const website = await put('ads_promoter_websites', { promoter_id: promoter, url: site, domain: `${w}.test`, verification_token: w, verification_method: 'dns_txt', verification_status: 'verified', review_note: w });
    await put('ads_promoter_apps', { promoter_id: promoter, app_name: w, bundle_id: w, platform: 'android', store_url: site }); const slot = await put('adstation_slots', { website_id: website, promoter_id: promoter, name: w, slot_type: 'direct', format: 'banner', slot_tag_id: randomUUID() });
    await put('adstation_direct_campaigns', { promoter_id: promoter, website_id: website, slot_id: slot, client_name: w, campaign_title: w, destination_url: site, headline: w, target_impressions: 10 });
    await put('ads_wordpress_installations', { website_id: website, promoter_id: promoter, connection_digest: w, connected_at: new Date() }, 'website_id'); await put('ads_setup_checks', { website_id: website, promoter_id: promoter, request_id: randomUUID(), challenge_hash: w, page_path: w, expires_at: later });
    await put('ads_embed_run_audits', { promoter_id: promoter, website_id: website, domain: `${w}.test`, referrer: site, run_timestamp: new Date() });
    await put('rewards_points_balances', { user_id: who, available_points: 50 });
    return { who, campaign, creative, submission, website, slot, billingTicket };
  }
  const totals = async (who: string) => ({ wallet: await sql('SELECT balance_usd_cents,locked_usd_cents,version FROM billing_wallets WHERE user_id=$1', [who]), payments: await sql('SELECT id,type,status,amount_usd_cents,reference,created_at FROM billing_transactions WHERE user_id=$1 ORDER BY id', [who]),
    payouts: await sql('SELECT * FROM billing_withdrawal_requests WHERE user_id=$1 ORDER BY id', [who]), escrow: await sql('SELECT * FROM ads_campaign_escrows WHERE user_id=$1', [who]), points: await sql('SELECT * FROM rewards_points_balances WHERE user_id=$1', [who]),
    everyone: await one('SELECT (SELECT sum(balance_usd_cents) FROM billing_wallets) AS wallets,(SELECT sum(amount_usd_cents) FROM billing_transactions) AS payments,(SELECT count(*) FROM billing_provider_events) AS events') });

  beforeAll(async () => {
    const url = new URL(process.env.PLAN0173STEPS_PG_URL!);
    if (url.hostname !== '127.0.0.1' || url.port !== '25486' || url.pathname !== '/plan0009_test' || url.username !== 'plan0009test') throw Error('Refusing non-disposable database');
    pool = new Pool({ connectionString: url.href, max: 12 }); db = drizzle(pool, { schema }); hash = await argon2.hash(password, { type: argon2.argon2id });
    const email = new EmailService(); (email as any).client = { transactionalEmails: { sendTransacEmail: async (message: any) => { sent.push({ ...message, to: message.to[0].email }); return {}; } } };
    emails = new SecurityEmailWorker(db, email); auth = new AuthService(db, {} as any, email, jwt); mfa = new MfaService(db, {} as any);
    const module = await Test.createTestingModule({ imports: [PassportModule.register({ defaultStrategy: 'jwt' })], controllers: [AccountDeletionController, AccountDeletionAdminController],
      providers: [JwtStrategy, { provide: 'DATABASE', useValue: db }, { provide: AccountDeletionService, useValue: new AccountDeletionService(db, mfa, new AuthStaffGrants(db)) }] }).overrideGuard(ThrottlerGuard).useValue({ canActivate: () => true }).compile();
    app = module.createNestApplication({ logger: false }); app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true, transformOptions: { enableImplicitConversion: true } }));
    await app.listen(0, '127.0.0.1'); base = await app.getUrl();
    ada = await staff('super_admin'); ben = await staff('super_admin'); sam = await staff('support_agent'); await authenticator(ben);
  }, 60_000);
  beforeEach(() => { sent.length = cardsOff.length = filesGone.length = 0; paystackDown = storageDown = false; });
  afterAll(async () => { await app?.close(); await pool?.end(); });

  test('every table in the database is on the delete-or-keep list', async () => {
    const listed = Object.values(DELETION_TABLES).flat(), real = await everyTable();
    expect(real.filter(name => !listed.includes(name))).toEqual([]); expect(listed.filter(name => !real.includes(name) && !NOT_HERE_YET.includes(name))).toEqual([]);
  });

  test('after deletion the personal words are only where the plan says, totals match, and the address is free again', async () => {
    const word = `zq${randomUUID().replaceAll('-', '').slice(0, 20)}`, made = await fullAccount(word), { who } = made, other = await fullAccount(`yk${randomUUID().replaceAll('-', '').slice(0, 20)}`), otherBefore = await find((await one('SELECT email FROM users WHERE id=$1', [other.who])).email.split('@')[0]);
    const before = await totals(who); expect(Object.keys(await find(word)).length).toBeGreaterThan(30);
    const held = token(who), id = await close(who);
    // Closed at once.
    expect((await fetch(`${base}/auth/account-deletion`, { headers: { Authorization: `Bearer ${held}` } })).status).toBe(401); await expect(auth.login({ email: `${word}@example.test`, password } as any, {} as any)).rejects.toBeTruthy();
    expect(await one('SELECT (SELECT count(*) FROM refresh_tokens WHERE user_id=$1 AND revoked_at IS NULL)::integer AS sessions,(SELECT count(*) FROM ads_advertiser_api_keys WHERE advertiser_id=$1 AND revoked_at IS NULL)::integer AS keys,(SELECT count(*) FROM ads_wordpress_installations i JOIN ads_promoters p ON p.id=i.promoter_id WHERE p.user_id=$1)::integer AS wordpress,(SELECT is_active FROM ads_promoter_websites WHERE id=$2) AS website,(SELECT is_active FROM adstation_slots WHERE id=$3) AS slot', [who, made.website, made.slot]))
      .toEqual({ sessions: 0, keys: 0, wordpress: 0, website: false, slot: false });
    expect((await call('GET', `platform-access/deletions/${id}`, ada)).body.data).toMatchObject({ state: 'deleting', email: `${word}@example.test`, recordKept: true });
    await finish(id);
    expect(await waiting(id)).toEqual([]); expect(await state(id)).toBe('done');
    const left = await find(word); expect(Object.keys(left).sort()).toEqual(['billing_bank_accounts', 'closed_account_records', 'support_messages', 'support_ticket_audit', 'support_tickets']); expect(left).toMatchObject({ billing_bank_accounts: 1, support_tickets: 1, support_messages: 1 });
    expect(await one('SELECT recipient_code,account_name FROM billing_bank_accounts WHERE user_id=$1', [who])).toEqual({ recipient_code: null, account_name: `${word} paid` }); expect((await one('SELECT category FROM support_tickets WHERE user_id=$1', [who])).category).toBe('billing');
    expect(await totals(who)).toEqual(before); expect(cardsOff.sort()).toEqual([`${word}_1111`, `${word}_2222`]); expect(filesGone.sort()).toEqual([`${word}/one.png`, `${word}/two.png`]);
    expect((await one('SELECT snapshot FROM ads_campaign_submissions WHERE id=$1', [made.submission])).snapshot).toEqual({ retainedHash: 'kept-hash', purged: true });
    expect((await one("SELECT raw_payload->'data' AS data FROM billing_provider_events WHERE reference LIKE 'charge.success:%' AND reference IN (SELECT 'charge.success:'||reference FROM billing_transactions WHERE user_id=$1)", [who])).data).toMatchObject({ amount: 1, domain: 'test' });
    expect(await find((await one('SELECT email FROM users WHERE id=$1', [other.who])).email.split('@')[0])).toEqual(otherBefore); expect((await one('SELECT status FROM users WHERE id=$1', [other.who])).status).toBe('ACTIVE');
    // The person was told first, then the security address.
    expect(sent.some(mail => mail.to === `${word}@example.test` && mail.subject.includes('Your account is closed'))).toBe(true); sent.length = 0; await emails.dispatch(); const recorded = sent.filter(mail => mail.subject.includes('An account was deleted')); expect(recorded.length).toBeGreaterThan(0); expect(recorded[0].textContent).toContain(who);
    const again = await person(`${word}@example.test`); expect(again).not.toBe(who); expect((await call('GET', 'account-deletion', again)).body.data.request).toBeNull();
    // The locked record: admins only, with a reason, and every viewing is saved.
    expect((await admin(`${id}/record`, sam, { reason: 'Chargeback' })).status).toBe(403); expect((await admin(`${id}/record`, ada, { reason: 'x' })).status).toBe(400); expect(await sql('SELECT 1 FROM closed_account_record_views WHERE user_id=$1', [who])).toHaveLength(0);
    const seen = await admin(`${id}/record`, ada, { reason: 'Chargeback' }); expect(seen.body.data).toMatchObject({ email: `${word}@example.test`, name: `${word} Person`, country: 'NG', owedUsdCents: 120 }); expect(new Date(seen.body.data.keepUntil).getUTCFullYear() - new Date(seen.body.data.closedAt).getUTCFullYear()).toBe(6);
    expect(await sql('SELECT viewed_by,reason FROM closed_account_record_views WHERE user_id=$1', [who])).toEqual([{ viewed_by: ada, reason: 'Chargeback' }]);
    expect((await call('GET', `platform-access/deletions/${id}`, ada)).body.data).toMatchObject({ state: 'done', email: null, name: null });
  });

  test('an account that never moved money leaves no locked record', async () => {
    const word = `zq${randomUUID().replaceAll('-', '').slice(0, 20)}`, who = await person(`${word}@example.test`); await sql('INSERT INTO individual_profiles(user_id,full_name) VALUES($1,$2)', [who, word]);
    const id = await close(who); await finish(id); expect(await state(id)).toBe('done'); expect(await find(word)).toEqual({}); expect((await admin(`${id}/record`, ada, { reason: 'Looking' })).status).toBe(404);
  });

  test('wrong, used and new authenticators, and anything that changed since the first approval, close nothing', async () => {
    const who = await person(), id = await approved(who), untouched = async () => { expect(await state(id)).toBe('approved_once'); expect((await one('SELECT status FROM users WHERE id=$1', [who])).status).toBe('ACTIVE'); expect(await sql('SELECT 1 FROM account_deletion_steps WHERE case_id=$1', [id])).toHaveLength(0); };
    const good = await freshCode(), wrong = good === '000000' ? '111111' : '000000';
    expect((await admin(`${id}/confirm`, ben, { code: wrong })).body.code).toBe('CODE_REJECTED'); expect((await admin(`${id}/confirm`, ada, { code: good })).status).toBe(403); expect((await admin(`${id}/confirm`, sam, { code: good })).status).toBe(403); expect((await call('POST', `platform-access/deletions/${id}/confirm`, undefined, { code: good })).status).toBe(401); await untouched();
    const cat = await staff('super_admin'); expect((await admin(`${id}/confirm`, cat, { code: good })).body.code).toBe('AUTHENTICATOR_REQUIRED'); await authenticator(cat, '47 hours'); expect((await admin(`${id}/confirm`, cat, { code: code(cat) })).body.code).toBe('AUTHENTICATOR_WAITING'); await untouched();
    await sql('INSERT INTO billing_wallets(user_id,balance_usd_cents,locked_usd_cents) VALUES($1,900,0)', [who]); const late = await admin(`${id}/confirm`, ben, { code: await freshCode() }); expect(late.status).toBe(409); expect(late.body.code).toBe('DELETION_BLOCKED'); await untouched();
    await sql('UPDATE billing_wallets SET balance_usd_cents=0 WHERE user_id=$1', [who]); const used = await freshCode(), both = await Promise.all([admin(`${id}/confirm`, ben, { code: used }), admin(`${id}/confirm`, ben, { code: used })]);
    expect(both.map(r => r.status).sort()[0]).toBe(200); expect(both.filter(r => r.status === 200)).toHaveLength(1); expect(await state(id)).toBe('deleting'); expect((await call('DELETE', 'account-deletion', who)).status).toBe(401); expect((await admin(`${id}/decision`, ada, { decision: 'refuse', reason: 'Too late' })).status).toBe(409);
  });

  test('Paystack or storage failing keeps the case open and the address in place, and a later try finishes', async () => {
    const word = `zq${randomUUID().replaceAll('-', '').slice(0, 20)}`, { who } = await fullAccount(word), before = await totals(who), id = await close(who); paystackDown = storageDown = true; await finish(id);
    expect(await waiting(id)).toEqual(['address', 'files', 'saved_cards']); expect(await state(id)).toBe('deleting'); expect((await one('SELECT email FROM users WHERE id=$1', [who])).email).toBe(`${word}@example.test`);
    const steps = (await call('GET', `platform-access/deletions/${id}`, ada)).body.data.steps; expect(steps.find((s: any) => s.step === 'saved_cards').lastErrorCode).toBe('PAYSTACK_NOT_CONFIRMED'); expect(steps.find((s: any) => s.step === 'files').lastErrorCode).toBe('STORAGE_NOT_CONFIRMED'); expect(JSON.stringify(steps)).not.toContain(word);
    expect(await one('SELECT (SELECT count(*) FROM billing_saved_cards WHERE user_id=$1)::integer AS cards,(SELECT count(*) FROM ads_media_assets WHERE owner_id=$1 AND status=$2)::integer AS files', [who, 'ready'])).toEqual({ cards: 2, files: 2 });
    paystackDown = storageDown = false; expect((await admin(`${id}/steps/files`, sam)).status).toBe(403); expect((await admin(`${id}/steps/files`, ada)).body.data.state).toBe('waiting'); expect((await admin(`${id}/steps/nothing`, ada)).status).toBe(404);
    await run(); await run(); expect(await state(id)).toBe('done'); expect(await totals(who)).toEqual(before);
  });

  test('steps that run twice, at the same moment or after a crash give the same result', async () => {
    const word = `zq${randomUUID().replaceAll('-', '').slice(0, 20)}`, { who } = await fullAccount(word), before = await totals(who), id = await close(who); await emails.dispatch();
    const all = Object.values(works).flatMap(list => Object.entries(list)).filter(([step]) => step !== 'address'), job = { db, caseId: id, userId: who };
    for (let i = 0; i < 2; i++) for (const [, work] of all) await work(job); // Done, but the server stopped before it was marked.
    expect(await waiting(id)).toHaveLength(13); await Promise.all([run(), run(), run()]); await run(); await tick(id); await tick(id); await Promise.all([run(), run()]); await run();
    expect(await state(id)).toBe('done'); expect(await totals(who)).toEqual(before); expect(await sql("SELECT 1 FROM security_email_outbox WHERE event_key=$1", [`deletion-recorded:${id}`])).toHaveLength(1);
  });

  test('a step refuses an open account, another person\'s case and a finished case', async () => {
    const open = await person(), closing = await person(), id = await close(closing);
    for (const list of Object.values(works)) for (const [step, work] of Object.entries(list)) if (!['saved_cards', 'files'].includes(step)) await expect(work({ db, caseId: id, userId: open })).rejects.toThrow('ACCOUNT_NOT_CLOSED');
    await sql("UPDATE users SET status='ACTIVE' WHERE id=$1", [closing]); await expect(AUTH_DELETION_STEPS.profile({ db, caseId: id, userId: closing })).rejects.toThrow('ACCOUNT_NOT_CLOSED'); await sql("UPDATE users SET status='DELETED' WHERE id=$1", [closing]);
    await finish(id); await expect(AUTH_DELETION_STEPS.profile({ db, caseId: id, userId: closing })).rejects.toThrow('ACCOUNT_NOT_CLOSED');
  });

  test('tables that no migration makes are cleared where they exist', async () => {
    const { getTableConfig } = require('drizzle-orm/pg-core'), w = `zq${randomUUID().replaceAll('-', '').slice(0, 20)}`, who = await person(), friend = await person(), tables = [schema.growthReferralCodes, schema.growthReferrals, schema.growthShareLinks, schema.growthLinkClicks, schema.analyticsEvents, schema.userNotifications, schema.notificationPreferences];
    for (const table of tables) { const { name, columns } = getTableConfig(table); await sql(`CREATE TABLE ${name}(${columns.map((c: any) => `"${c.name}" ${c.enumValues?.length ? 'text' : c.getSQLType()}`).join(',')})`); }
    try {
      await sql('INSERT INTO growth_referral_codes(user_id,code) VALUES($1,$2),($3,$4)', [who, w, friend, 'FRIEND']); await sql('INSERT INTO growth_share_links(user_id,share_code) VALUES($1,$2)', [who, `s${w}`]); await sql("INSERT INTO growth_link_clicks(code,ip_address) VALUES($1,'1'),($2,'2'),('FRIEND','3')", [w, `s${w}`]);
      await sql('INSERT INTO growth_referrals(referrer_id,referee_id,referral_code,signup_ip,status) VALUES($1,$2,$3,$4,$5),($2,$1,$6,$3,$5)', [who, friend, w, 'friend-ip', 'qualified', 'FRIEND']);
      await sql('INSERT INTO analytics_events(user_id,path) VALUES($1,$2),($3,$4)', [who, w, friend, 'kept']); await sql('INSERT INTO user_notifications(user_id,title) VALUES($1,$2),($3,$4)', [who, w, friend, 'kept']); await sql('INSERT INTO notification_preferences(user_id) VALUES($1),($2)', [who, friend]);
      const id = await close(who); await finish(id); expect(await state(id)).toBe('done'); expect(await find(w)).toEqual({});
      expect(await sql('SELECT referrer_id,referral_code,signup_ip,status FROM growth_referrals ORDER BY referral_code')).toEqual(expect.arrayContaining([{ referrer_id: who, referral_code: 'deleted', signup_ip: 'friend-ip', status: 'qualified' }, { referrer_id: friend, referral_code: 'FRIEND', signup_ip: null, status: 'qualified' }]));
      for (const table of ['growth_referral_codes', 'growth_link_clicks', 'analytics_events', 'user_notifications', 'notification_preferences']) expect(await sql(`SELECT 1 FROM ${table}`)).toHaveLength(1);
    } finally { for (const table of tables) await sql(`DROP TABLE ${getTableConfig(table).name}`); }
  });

  test('the address waits for the last email and for the steps done outside', async () => {
    const who = await person(), id = await close(who); await run(); await tick(id); await run(); expect(await waiting(id)).toEqual(['address']);
    await emails.dispatch(); await run(); expect(await state(id)).toBe('done');
  });
});
