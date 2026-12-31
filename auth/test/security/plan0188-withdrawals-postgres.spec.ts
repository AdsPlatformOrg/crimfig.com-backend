// Release settings are changed only inside this test.
jest.mock('../../../shared/src/financial-security/policy.config', () => {
  const actual = jest.requireActual('../../../shared/src/financial-security/policy.config');
  const released = { ...actual.FINANCIAL_SECURITY_POLICY, executionEnabled: true, releasedEnvironments: ['test'] };
  return { ...actual, FINANCIAL_SECURITY_POLICY: released, withdrawalReleased: (environment: string) => actual.withdrawalReleased(environment, released) };
});
jest.mock('../../src/config/config', () => ({ config: { NODE_ENV: 'test', ENCRYPTION: { KEY: 'ab'.repeat(32) }, JWT: {}, EMAIL: {}, APP: {}, FINANCIAL_AUTH: {} } }));
// The real library, loaded by Node because Jest cannot parse its ESM dependency.
jest.mock('otplib', () => jest.requireActual('node:module').Module._load(require.resolve('otplib'), module, false));
import { createHash, generateKeyPairSync, randomUUID, sign } from 'crypto';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { getTableConfig, PgDialect } from 'drizzle-orm/pg-core';
import * as schema from '@crimfig/database/schema';
import { adminActionMessage, AdminActionProof, FINANCIAL_SECURITY_POLICY as policy, FinancialAlertMonitor, FinancialEvidenceService, FinancialIncidentOperations, FinancialNoticeWorker, FinancialPrivateApi,
  FinancialProof, IndependentWithdrawalExecutor, PaystackProviderBroker, PostgresFinancialAuthority, proofMessage, financialKeyId, readPrivateResponse, signPrivateRequest, trustedWorkloads, withdrawalDigest } from '@crimfig/shared';
import { PostgresQuoteSource } from '../../../api/billing-api/src/financial-security/quote-source';
import { GatewayEvidenceProvider, PostgresEvidenceSource } from '../../../api/billing-api/src/financial-security/evidence-source';
import { assertLimitedRole } from '../../../api/billing-api/src/financial-security/worker-runtime';
import { BankAccountsService } from '../../../api/billing-api/src/modules/bank-accounts/bank-accounts.service';
import { ExchangeRateService } from '../../../api/billing-api/src/modules/exchange-rate/exchange-rate.service';
import { WithdrawalAuthorityClient } from '../../../api/billing-api/src/modules/withdrawals/withdrawal-authority.client';
import { WithdrawalDispatchService } from '../../../api/billing-api/src/modules/withdrawals/withdrawal-dispatch.service';
import { WithdrawalLedgerService } from '../../../api/billing-api/src/modules/withdrawals/withdrawal-ledger.service';
import { WithdrawalPayoutWorker } from '../../../api/billing-api/src/modules/withdrawals/withdrawal-payout.worker';
import { WithdrawalsService } from '../../../api/billing-api/src/modules/withdrawals/withdrawals.service';
import { config } from '../../src/config/config';
import { SecurityEmailWorker } from '../../src/modules/email/security-email.worker';
import { securityNoticeText } from '../../src/modules/email/security-notice-text';
import { AdminSecurityService } from '../../../api/billing-api/src/modules/withdrawals/admin-security.service';
import { ProviderRefusedError } from '../../../shared/src/financial-security/paystack-adapter';
import { FinancialAuthorizationService } from '../../src/modules/financial-authorization/financial-authorization.service';
import { MfaService } from '../../src/modules/mfa/mfa.service';
const { generateSync } = require('otplib');
const setup = require('../../../scripts/financial-reviewer-setup.cjs');

const run = process.env.PLAN0009_PG_URL ? describe : describe.skip;
run('PLAN-0188 withdrawal requests on real PostgreSQL with production services and roles', () => {
  const owner = '11111111-1111-4111-8111-111111111111', reviewer = '22222222-2222-4222-8222-222222222222', second = '33333333-3333-4333-8333-333333333333', bank = '44444444-4444-4444-8444-444444444444';
  const model = 'plan0188_model', secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP', person = (user: string) => user === owner ? `account:${owner}` : `person-${user.slice(0, 1)}`;
  const pair = () => { const k = generateKeyPairSync('ed25519'); return { key: k.privateKey, private: k.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    public: k.publicKey.export({ type: 'spki', format: 'pem' }).toString(), der: k.publicKey.export({ type: 'spki', format: 'der' }).toString('base64') }; };
  const auth = pair(), workload = pair(), authority = pair(), devices = { [reviewer]: pair(), [second]: pair() } as Record<string, ReturnType<typeof pair>>;
  const authId = financialKeyId(auth.public);
  const deviceId = (user: string) => setup.deviceKey(devices[user].der).keyId;
  const pools: Record<string, Pool> = {};
  let admin: Pool, db: any, api: FinancialPrivateApi, evidence: FinancialEvidenceService, transfers: any[], balance: number, providerDown: boolean, submit: jest.Mock;
  let ledger: WithdrawalLedgerService, client: WithdrawalAuthorityClient, withdrawals: WithdrawalsService, payouts: WithdrawalDispatchService, worker: WithdrawalPayoutWorker, authz: FinancialAuthorizationService, mfa: MfaService;
  let codes: string[], mailAccepted: boolean, gatewayCalls: string[], dropAnswer: string | null;
  const q = async (text: string, values: unknown[] = []) => (await admin.query(text, values)).rows;
  const call = async (path: string, body: object, role = 'billing') => { const request = role === 'auth' ? signPrivateRequest(path, body, authId, auth.private) : signPrivateRequest(path, body, role, workload.private); return readPrivateResponse(await api.handle(path, request) as any, request, { authority: authority.public }) as any; };
  const paystack = (async (url: any) => {
    if (providerDown) throw new Error('down');
    const path = new URL(url).pathname, reference = path.split('/')[3];
    const data = path === '/balance' ? [{ currency: 'NGN', balance }] : reference ? transfers.find(t => t.reference === reference) : transfers;
    return new Response(JSON.stringify({ status: !!data, data, meta: { total: transfers.length } }), { status: data ? 200 : 404 });
  }) as typeof fetch;

  beforeAll(async () => {
    const url = new URL(process.env.PLAN0009_PG_URL!);
    if (url.hostname !== '127.0.0.1' || !['25432', '25444', '25452'].includes(url.port) || url.pathname !== '/plan0009_test' || url.username !== 'plan0009test') throw Error('Refusing non-disposable database');
    admin = new Pool({ connectionString: url.href, max: 8, options: `-c search_path=${model}` }); db = drizzle(admin, { schema });
    const folder = resolve(__dirname, '../../../shared/src/financial-security');
    for (const file of ['authority-schema.sql', 'authority-schema-002-pilot.sql', 'authority-schema-003-computers.sql', 'authority-schema-004-safe-sending.sql', 'authority-grants.sql']) await admin.query(readFileSync(resolve(folder, file), 'utf8'));
    await q(`CREATE SCHEMA ${model}`);
    // Actual Drizzle columns, enums, unique constraints and foreign keys, followed by the real migrations.
    const tables = [schema.users, schema.individualProfiles, schema.mfaDevices, schema.billingExchangeRates, schema.billingWallets, schema.billingTransactions, schema.billingProviderEvents, schema.billingBankAccounts, schema.billingWithdrawalRequests] as any[], known = tables.map(getTableName);
    const enums = new Map(tables.flatMap(t => Object.values(getTableColumns(t)) as any[]).filter(c => c.enum).map(c => [c.enum.enumName, c.enum.enumValues]));
    for (const [name, values] of enums) await q(`CREATE TYPE "${name}" AS ENUM (${values.map((v: string) => `'${v}'`).join(',')})`);
    const literal = (value: any) => value?.queryChunks ? new PgDialect().sqlToQuery(value).sql : typeof value === 'object' ? `'${JSON.stringify(value)}'` : typeof value === 'string' ? `'${value}'` : String(value);
    for (const table of tables) {
      const info = getTableConfig(table), parts = info.columns.map((c: any) => `"${c.name}" ${c.getSQLType()}${c.primary ? ' PRIMARY KEY' : ''}${c.notNull ? ' NOT NULL' : ''}${c.isUnique ? ' UNIQUE' : ''}${c.default === undefined ? '' : ` DEFAULT ${literal(c.default)}`}`);
      for (const u of info.uniqueConstraints) parts.push(`UNIQUE(${u.columns.map(c => `"${c.name}"`).join(',')})`);
      for (const index of info.indexes as any[]) if (index.config.unique && !index.config.where) parts.push(`UNIQUE(${index.config.columns.map((c: any) => `"${c.name}"`).join(',')})`);
      for (const fk of info.foreignKeys) { const r = fk.reference(); if (known.includes(getTableName(r.foreignTable))) parts.push(`FOREIGN KEY ("${r.columns[0].name}") REFERENCES "${getTableName(r.foreignTable)}"("${r.foreignColumns[0].name}")`); }
      await q(`CREATE TABLE "${info.name}" (${parts.join(',')})`);
    }
    await q(`CREATE TABLE platform_roles(key text PRIMARY KEY,scopes text[]);
      CREATE TABLE platform_user_role_grants(user_id uuid,role_key text,scope text,state text DEFAULT 'active',valid_from timestamptz DEFAULT now()-interval '30 days',expires_at timestamptz,version integer DEFAULT 1)`);
    for (const file of ['0027_financial_auth_challenges.sql', '0070_withdrawal_requests.sql', '0081_admin_security_reads.sql']) await q(readFileSync(resolve(__dirname, '../../../database/migrations', file), 'utf8').replace(/public\./g, `${model}.`));
    for (const name of ['gateway', 'worker', 'provisioner', 'reader']) {
      await q(`DROP ROLE IF EXISTS p188_${name}; CREATE ROLE p188_${name} LOGIN`);
      await q(name === 'reader' ? `GRANT USAGE ON SCHEMA ${model} TO p188_reader; GRANT SELECT ON ALL TABLES IN SCHEMA ${model} TO p188_reader` : `GRANT crimfig_${name} TO p188_${name}`);
      const login = new URL(url.href); login.username = `p188_${name}`;
      pools[name] = new Pool({ connectionString: login.href, max: 4, options: `-c search_path=${model}` });
    }
    Object.assign(process.env, { FINANCIAL_AUTHORITY_URL: 'https://gateway.invalid', BILLING_FINANCIAL_WORKLOAD_PRIVATE_KEY: workload.private, BILLING_FINANCIAL_WORKLOAD_KEY_ID: 'billing', FINANCIAL_AUTHORITY_PUBLIC_KEYS: JSON.stringify({ authority: authority.public }) });
    Object.assign(config.FINANCIAL_AUTH, { AUTHORITY_URL: 'https://gateway.invalid', AUTHORITY_PUBLIC_KEYS: JSON.stringify({ authority: authority.public }), SIGNING_PRIVATE_KEY: auth.private });
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (url: any, init: any) => {
      const { hostname, pathname } = new URL(url); if (hostname !== 'gateway.invalid') throw new Error('No network in this test');
      gatewayCalls.push(pathname.split('/').pop()!);
      try { const answer = await api.handle(pathname, JSON.parse(init.body)); if (dropAnswer && pathname.endsWith(dropAnswer)) throw new Error('lost'); return new Response(JSON.stringify(answer)); } catch { return new Response('{}', { status: 403 }); }
    });
  }, 30_000);
  afterAll(async () => {
    jest.restoreAllMocks();
    for (const pool of Object.values(pools)) await pool.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${model} CASCADE; DROP SCHEMA IF EXISTS financial_authority CASCADE`);
    for (const role of ['p188_gateway', 'p188_worker', 'p188_provisioner', 'p188_reader', 'crimfig_gateway', 'crimfig_worker', 'crimfig_provisioner']) await admin?.query(`DROP ROLE IF EXISTS ${role}`);
    await admin?.end();
  });
  beforeEach(async () => {
    await q(`SET session_replication_role=replica; TRUNCATE ${['runtime_readiness', 'workload_nonces', 'intents', 'assessments', 'platform_admins', 'used_nonces', 'admin_devices', 'admin_action_receipts', 'incident_subjects', 'allocations', 'holds', 'audit', 'incidents', 'alert_deliveries', 'service_heartbeats', 'pending_admin_actions', 'device_audit', 'notices'].map(t => `financial_authority.${t}`).join(',')} CASCADE; RESET session_replication_role`);
    await q('TRUNCATE users,platform_roles,platform_user_role_grants,billing_provider_events,billing_exchange_rates,security_email_outbox CASCADE');
    Object.assign(config.FINANCIAL_AUTH, { SIGNING_PRIVATE_KEY: auth.private });
    codes = []; mailAccepted = true; gatewayCalls = []; dropAnswer = null; transfers = []; balance = 10_000_000; providerDown = false;
    const mail = { sendWithdrawalCode: jest.fn(async (_to: any, details: any) => { codes.push(details.code); return mailAccepted; }) } as any;
    mfa = new MfaService(db, {} as any); authz = new FinancialAuthorizationService(db, mfa, mail);
    const fx = new ExchangeRateService(db), provider = { paymentDomain: () => 'test', verifyTransfer: async (reference: string) => { const t = transfers.find(x => x.reference === reference); if (!t) throw new Error('not found'); return t; } } as any;
    ledger = new WithdrawalLedgerService(db, provider, fx); client = new WithdrawalAuthorityClient(); payouts = new WithdrawalDispatchService(ledger, provider, client);
    withdrawals = new WithdrawalsService(db, {} as any, fx, provider, ledger, payouts, client); worker = new WithdrawalPayoutWorker(db, client, ledger, payouts, fx);
    await q("INSERT INTO platform_roles VALUES('super_admin','{auth,auth_finance}')");
    for (const user of [owner, reviewer, second]) {
      await q("INSERT INTO users(id,email,status,is_email_verified,mfa_enabled,created_at) VALUES($1,$2,'ACTIVE',true,$3,now()-interval '90 days')", [user, `${user.slice(0, 1)}@example.test`, user !== owner]);
      if (user === owner) continue;
      await q("INSERT INTO mfa_devices(user_id,type,is_verified,confirmed_at,secret_or_public_key) VALUES($1,'TOTP',true,now()-interval '30 days',$2)", [user, (mfa as any).encryptSecret(secret)]);
      await q("INSERT INTO auth_financial_identities VALUES($1,$2,true,now()-interval '20 days')", [user, person(user)]);
      await q("INSERT INTO platform_user_role_grants VALUES($1,'super_admin','auth_finance')", [user]);
      await provision({ command: 'device', userId: user, personId: person(user), publicKey: devices[user].der });
    }
    await waitOver();
    await q('INSERT INTO billing_wallets(user_id,balance_usd_cents) VALUES($1,50000)', [owner]);
    await rate(1000);
    await q("INSERT INTO billing_bank_accounts(id,user_id,bank_name,bank_code,account_number,account_name,recipient_code,is_verified,updated_at) VALUES($1,$2,'Test Bank','001','0001234567','Pat Owner','RCP_o1',true,now()-interval '10 days')", [bank, owner]);
    await q("UPDATE auth_financial_identities SET recovery_cleared_at=now()-interval '20 days' WHERE user_id=$1", [owner]);
    await deposit(50000);
    await q("INSERT INTO financial_authority.service_heartbeats VALUES('alerts',now())");
    submit = jest.fn(async (b: any, payout: any) => { transfers.push({ reference: b.reference, amount: payout.amountKobo, currency: 'NGN', domain: 'test', status: 'pending', transfer_code: 'TRF_1', recipient: { recipient_code: b.recipientCode } });
      return { reference: b.reference, digest: withdrawalDigest(b), receipt: 'TRF_1' }; });
    const executor = new IndependentWithdrawalExecutor(new PostgresFinancialAuthority(pools.gateway), { submit, balanceKobo: async () => balance }, { independentlyVerified: async () => (await pools.gateway.query("SELECT ready FROM financial_authority.runtime_readiness WHERE id='withdrawal' AND valid_until>clock_timestamp()")).rows[0]?.ready === true }, { [authId]: auth.public });
    api = new FinancialPrivateApi(new PostgresFinancialAuthority(pools.gateway), new PostgresQuoteSource(pools.reader), executor, trustedWorkloads({ [authId]: auth.public }, { billing: { publicKey: workload.public, role: 'billing' }, evidence: { publicKey: workload.public, role: 'evidence' } }),
      { [authId]: auth.public }, 'authority', authority.private, new PaystackProviderBroker('sk_test_' + 'x'.repeat(24), paystack), new FinancialIncidentOperations(pools.gateway));
    const viaGateway = (async (_url: any, init: any) => new Response(JSON.stringify(await api.handle('/internal/v1/provider/observe', JSON.parse(init.body))))) as typeof fetch;
    evidence = new FinancialEvidenceService(pools.worker, new PostgresFinancialAuthority(pools.worker), new PostgresEvidenceSource(pools.reader),
      new GatewayEvidenceProvider('https://gateway.invalid', 'evidence', workload.private, { authority: authority.public }, 'test', viaGateway), 'test');
  });

  // ── Helpers ───────────────────────────────────────────────────────────────
  async function provision(input: object) { const c = await pools.provisioner.connect(); try { return await setup.device(c, { operator: 'Ada', verifiedBy: 'Ben', ...input }); } finally { c.release(); } }
  /** PLAN-0194: a new computer waits 48 hours. Only a test administrator can skip that. */
  const waitOver = () => q("SET session_replication_role=replica; UPDATE financial_authority.admin_devices SET usable_from=now()-interval '1 day'; RESET session_replication_role");
  async function rate(value: number) {
    await q("INSERT INTO billing_exchange_rates(usd_to_ngn,source,raw_main_response,fetched_at) VALUES($1,'exchangerate_api',$2,now())", [value, { result: 'success', base_code: 'USD', rates: { NGN: value }, time_last_update_unix: Math.floor(Date.now() / 1000) - 60 }]);
  }
  async function deposit(cents: number, domain = 'test', processed = true) {
    const reference = randomUUID();
    await q("INSERT INTO billing_transactions(user_id,type,status,provider,reference,amount_usd_cents) VALUES($1,'wallet_fund','completed','paystack',$2,$3)", [owner, reference, cents]);
    await q("INSERT INTO billing_provider_events(provider,reference,event_type,processed,raw_payload) VALUES('paystack',$1,'charge.success',$2,$3)", [`charge.success:${reference}`, processed, { data: { domain } }]);
  }
  const wallet = async () => (await q('SELECT balance_usd_cents AS available,locked_usd_cents AS locked FROM billing_wallets WHERE user_id=$1', [owner]))[0];
  const status = async (reference: string) => (await q('SELECT status FROM billing_withdrawal_requests WHERE paystack_transfer_reference=$1', [reference]))[0]?.status;
  const emails = async (user: string | null = owner) => (await q('SELECT kind FROM security_email_outbox WHERE user_id IS NOT DISTINCT FROM $1 ORDER BY created_at', [user])).map(r => r.kind);
  /** Lets the next code be requested without waiting a real minute. */
  const forgetCodes = () => q('SET session_replication_role=replica; DELETE FROM auth_financial_challenges; RESET session_replication_role');
  async function prepare(amountUsd = 50) {
    const input = { userId: owner, requestId: randomUUID(), bankAccountId: bank, amountUsd }, quote = await withdrawals.quoteWithdrawal(input), full = { ...input, quoteId: quote.quoteId as string };
    return { full, quote, ...await withdrawals.prepareAuthorization(full) as { reference: string; digest: string } };
  }
  async function ask(amountUsd = 50) {
    await forgetCodes();
    const w = await prepare(amountUsd), challenge = await authz.begin(owner, w.reference), ownerProof = await authz.confirm(owner, challenge.challengeId, codes[codes.length - 1]);
    const result = await withdrawals.requestWithdrawal({ ...w.full, ownerProof }); return { ...w, ownerProof, result };
  }
  const totp = () => generateSync({ secret, epoch: Math.floor(Date.now() / 1000), period: 30, digits: 6 });
  function deviceProof(digest: string, actor: string, change: Partial<FinancialProof> = {}, key = devices[actor].key): FinancialProof {
    const now = Date.now(), value: FinancialProof = { version: 2, keyId: deviceId(actor), purpose: 'independent_review', method: 'device', audience: 'financial-executor', environment: 'test', digest, actorId: actor, personId: person(actor), nonce: randomUUID(), issuedAt: now, expiresAt: now + 200_000, signature: '', ...change };
    value.signature = sign(null, proofMessage(value), key).toString('base64url'); return value;
  }
  async function stepUp(items: { reference: string; digest: string }[], actor = reviewer) {
    await q('DELETE FROM auth_financial_totp_uses');
    const begun = await authz.beginReview(actor, items) as any; if (!begun.challengeId) return { begun, proof: null as any };
    return { begun, proof: await authz.confirm(actor, begun.challengeId, totp()) };
  }
  async function approve(list: { reference: string; digest: string }[], actor = reviewer) {
    const { begun, proof } = await stepUp(list, actor); if (!proof) return { approved: [], leftOut: begun.leftOut };
    return client.approve(actor, { covered: begun.items.map((i: any) => i.digest), stepUp: proof, items: begun.items.map((i: any) => ({ reference: i.reference, proof: deviceProof(i.digest, actor) })) });
  }
  const paid = (reference: string, outcome = 'success') => ({ ...transfers.find(t => t.reference === reference), status: outcome });

  // ── Asking ────────────────────────────────────────────────────────────────
  test('a request with an emailed code waits, one admin approves it, and it is sent once and paid', async () => {
    const w = await ask();
    expect(w.result).toMatchObject({ status: 'pending', confirmation: 'waiting_for_approval' }); expect(await wallet()).toEqual({ available: 45000, locked: 5000 });
    await evidence.tick(); await worker.tick(); expect(submit).not.toHaveBeenCalled(); expect(await status(w.reference)).toBe('pending');
    expect(await client.computers(reviewer)).toEqual({ keyIds: [deviceId(reviewer)], waiting: [], canReview: true });
    // Someone who cannot approve yet still learns what is missing, and never sees another person's computers.
    expect(await client.computers(owner)).toEqual({ keyIds: [], waiting: [], canReview: false });
    const queue = await client.queue(reviewer);
    expect(queue).toMatchObject({ total: 1, items: [{ reference: w.reference, digest: w.digest, amountUsdCents: 5000, reviews: 0, reviewersRequired: 1, reason: null, blocked: null, approved: false,
      details: { ownerEmail: '1@example.test', bankName: 'Test Bank', accountEnding: '4567', accountName: 'Pat Owner', availableUsdCents: 50000 } }] });
    expect(JSON.stringify(queue)).not.toContain('0001234567');
    expect(await approve([w])).toEqual({ approved: [w.reference], leftOut: [] });
    await Promise.all([worker.tick(), payouts.dispatch(owner, w.reference), payouts.dispatch(owner, w.reference)]);
    expect(submit).toHaveBeenCalledTimes(1); expect(submit.mock.calls[0][1]).toMatchObject({ amountKobo: 4_992_500, feeKobo: 7_500 }); expect(await status(w.reference)).toBe('processing');
    await ledger.complete(w.reference, paid(w.reference)); expect(await status(w.reference)).toBe('completed'); expect(await wallet()).toEqual({ available: 45000, locked: 0 });
    expect(await emails()).toEqual(['withdrawal_received', 'withdrawal_sent', 'withdrawal_paid']); expect(await emails(reviewer)).toEqual(['approval_needed']);
    expect(await q("SELECT kind,audience,detail FROM financial_authority.notices WHERE kind='payouts_approved' ORDER BY audience")).toEqual(['actor', 'security'].map(audience => ({ kind: 'payouts_approved', audience, detail: { count: 1, totalUsdCents: 5000 } })));
    transfers[0].status = 'success'; await evidence.tick(); expect(await q('SELECT outstanding,outcome FROM financial_authority.allocations')).toEqual([{ outstanding: false, outcome: 'success' }]);
  });
  test('an account can ask only with enough proven money, and is told why in neutral words', async () => {
    const can = () => withdrawals.availability(owner);
    expect(await can()).toMatchObject({ available: true, reason: null, availableUsdCents: 50000, minimumUsdCents: 500, maximumUsdCents: 25000 });
    expect(await withdrawals.availability(reviewer)).toMatchObject({ available: false, reason: 'bank_account_needed', availableUsdCents: 0 });
    await expect(prepare(251)).rejects.toThrow('up to $250'); await expect(prepare(4.99)).rejects.toThrow('Invalid');
    await q('UPDATE billing_wallets SET balance_usd_cents=3000'); await expect(prepare(30.01)).rejects.toThrow('up to $30.00'); expect(await can()).toMatchObject({ availableUsdCents: 3000 });
    await q('UPDATE billing_wallets SET balance_usd_cents=499'); expect(await can()).toMatchObject({ available: false, reason: 'below_minimum' });
    await q('UPDATE billing_wallets SET balance_usd_cents=50000');
    await q('UPDATE auth_financial_identities SET active=false WHERE user_id=$1', [owner]); expect(await can()).toMatchObject({ available: false, reason: 'contact_support' });
    await q('UPDATE auth_financial_identities SET active=true WHERE user_id=$1', [owner]);
    await q('UPDATE billing_bank_accounts SET updated_at=now()'); const waiting = await can(); expect(waiting).toMatchObject({ available: false, reason: 'waiting_period' }); expect(Date.parse(waiting.readyAt!) - Date.now()).toBeGreaterThan(23 * 3_600_000);
    await q('UPDATE users SET is_email_verified=false WHERE id=$1', [owner]); expect(await can()).toMatchObject({ reason: 'email_not_verified' });
    await q("UPDATE users SET status='SUSPENDED' WHERE id=$1", [owner]); expect(await can()).toMatchObject({ reason: 'account_not_active' });
    expect(await client.availability(owner, 'live')).toMatchObject({ available: false, reason: 'not_open' });
  });
  test.each([
    ['a credit without a provider record', async () => { await q('TRUNCATE billing_provider_events'); }, 0], ['a live deposit in test mode', async () => { await q("UPDATE billing_provider_events SET raw_payload='{\"data\":{\"domain\":\"live\"}}'"); }, 0],
    ['an unprocessed notice', async () => { await q('UPDATE billing_provider_events SET processed=false'); }, 0],
    ['money already spent', async () => { await q("INSERT INTO billing_transactions(user_id,type,status,provider,reference,amount_usd_cents) VALUES($1,'ads_spend','completed','internal','spend',46000)", [owner]); }, 4000],
    ['another waiting withdrawal', async () => { await q("INSERT INTO billing_transactions(user_id,type,status,provider,reference,amount_usd_cents) VALUES($1,'wallet_withdraw','pending','paystack','wd_other',46000)", [owner]); }, 4000],
  ])('%s does not count as available', async (_name, arrange, available) => {
    await arrange(); expect(await withdrawals.availability(owner)).toMatchObject({ availableUsdCents: available }); await expect(prepare()).rejects.toThrow(); expect(await wallet()).toEqual({ available: 50000, locked: 0 });
  });
  test('money that disappears between the quote and the code stops the request before anything is set aside', async () => {
    const w = await prepare(), challenge = await authz.begin(owner, w.reference), ownerProof = await authz.confirm(owner, challenge.challengeId, codes[0]);
    await q('UPDATE billing_wallets SET balance_usd_cents=100'); await expect(withdrawals.requestWithdrawal({ ...w.full, ownerProof })).rejects.toThrow(); expect(await wallet()).toEqual({ available: 100, locked: 0 });
  });
  test('a lost answer is recovered with the same request and money is set aside once', async () => {
    const w = await ask(); expect(await withdrawals.requestWithdrawal({ ...w.full, ownerProof: w.ownerProof })).toMatchObject({ alreadyReserved: true, status: 'pending' }); expect(await wallet()).toEqual({ available: 45000, locked: 5000 });
  });

  // ── Emailed code ──────────────────────────────────────────────────────────
  test('the code works once, only for its own withdrawal and account, and is never stored', async () => {
    const w = await prepare(), first = await authz.begin(owner, w.reference); expect(first.sentTo).toBe('1•••@example.test'); expect(codes[0]).toMatch(/^\d{6}$/);
    expect(JSON.stringify(await q('SELECT * FROM auth_financial_challenges'))).not.toContain(codes[0]);
    await expect(authz.confirm(reviewer, first.challengeId, codes[0])).rejects.toThrow('wrong or has expired');
    await expect(authz.begin(reviewer, w.reference)).rejects.toThrow(); await expect(authz.begin(owner, w.reference)).rejects.toThrow('Wait a minute');
    const proof = await authz.confirm(owner, first.challengeId, codes[0]); expect(proof).toMatchObject({ method: 'email', purpose: 'owner_authorization', digest: w.digest });
    await expect(authz.confirm(owner, first.challengeId, codes[0])).rejects.toThrow('wrong or has expired'); expect((await authz.read(owner, first.challengeId)).proof).toEqual(proof);
    const other = await prepare(20); await expect(withdrawals.requestWithdrawal({ ...other.full, ownerProof: proof })).rejects.toThrow();
  });
  test('five wrong codes stop every further try, and a new code cancels the old one', async () => {
    const w = await prepare(), later = (ms: number) => jest.spyOn(Date, 'now').mockReturnValue(start + ms), start = Date.now(), first = await authz.begin(owner, w.reference);
    try {
      later(61_000); const next = await authz.begin(owner, w.reference); if (codes[0] !== codes[1]) await expect(authz.confirm(owner, next.challengeId, codes[0])).rejects.toThrow('wrong');
      await expect(authz.confirm(owner, first.challengeId, codes[0])).rejects.toThrow('wrong');
      const wrong = String((Number(codes[1]) + 1) % 1_000_000).padStart(6, '0'); for (let i = 0; i < 5; i++) await expect(authz.confirm(owner, next.challengeId, wrong)).rejects.toThrow('wrong');
      await expect(authz.confirm(owner, next.challengeId, codes[1])).rejects.toThrow('wrong'); later(122_000); await expect(authz.begin(owner, w.reference)).rejects.toMatchObject({ status: 429 });
    } finally { (Date.now as jest.Mock).mockRestore(); }
  });
  test('a code that could not be emailed never works', async () => {
    mailAccepted = false; const w = await prepare(); await expect(authz.begin(owner, w.reference)).rejects.toMatchObject({ status: 503 });
    const [row] = await q('SELECT id FROM auth_financial_challenges'); await expect(authz.confirm(owner, row.id, codes[0])).rejects.toThrow('wrong');
  });

  // ── Approving ─────────────────────────────────────────────────────────────
  test('one code approves several requests; anything added, changed or not covered is left out', async () => {
    const a = await ask(50), b = await ask(60), c = await ask(70); await evidence.tick();
    await ledger.cancel(owner, c.reference);
    const { begun, proof } = await stepUp([a, { reference: b.reference, digest: 'f'.repeat(64) }, c]); expect(begun.items.map((i: any) => i.reference)).toEqual([a.reference]); expect(begun.leftOut).toEqual([{ reference: b.reference, reason: 'changed' }, { reference: c.reference, reason: 'changed' }]);
    const body = { covered: [a.digest], stepUp: proof, items: [a, b].map(w => ({ reference: w.reference, proof: deviceProof(w.digest, reviewer) })) };
    expect(await client.approve(reviewer, body)).toEqual({ approved: [a.reference], leftOut: [{ reference: b.reference, reason: 'not_covered' }] });
    await expect(client.approve(reviewer, body)).rejects.toThrow(); await expect(client.approve(reviewer, { ...body, covered: [a.digest, b.digest] })).rejects.toThrow();
    expect(await approve([a, b])).toEqual({ approved: [a.reference, b.reference], leftOut: [] }); await worker.tick(); expect(submit).toHaveBeenCalledTimes(2);
  });
  test('an emailed code, another person\'s computer or an unregistered computer cannot approve', async () => {
    const w = await ask(); await evidence.tick(); const { proof } = await stepUp([w]);
    const send = (change: any) => client.approve(reviewer, { covered: [w.digest], stepUp: proof, items: [{ reference: w.reference, proof: deviceProof(w.digest, reviewer) }], ...change });
    await expect(send({ stepUp: { ...w.ownerProof, actorId: reviewer, purpose: 'independent_review' } })).rejects.toThrow(); await expect(send({ stepUp: deviceProof(w.digest, reviewer) })).rejects.toThrow();
    await expect(send({ items: [{ reference: w.reference, proof: deviceProof(w.digest, second) }] })).rejects.toThrow('authenticator');
    expect(await send({ items: [{ reference: w.reference, proof: deviceProof(w.digest, reviewer, {}, pair().key) }] })).toMatchObject({ approved: [], leftOut: [{ reason: 'computer_not_registered' }] });
    await provision({ command: 'device-off', keyId: deviceId(reviewer) }); expect(await approve([w])).toMatchObject({ approved: [], leftOut: [{ reason: 'computer_not_registered' }] });
    await expect(client.queue(owner)).rejects.toThrow(); await expect(authz.beginReview(owner, [w])).rejects.toThrow(); await worker.tick(); expect(submit).not.toHaveBeenCalled();
    expect((await q("SELECT kind FROM financial_authority.notices WHERE actor_id=$1", [reviewer])).map(r => r.kind)).toContain('device_revoked');
  });
  test('an admin cannot approve for themselves or for a bank account they have used, even after removing it', async () => {
    const w = await ask(); await evidence.tick();
    await q("INSERT INTO billing_bank_accounts(user_id,bank_name,bank_code,account_number,account_name,recipient_code,is_verified) VALUES($1,'Test Bank','001','0001234567','Pat','RCP_r1',true)", [reviewer]); await q('DELETE FROM billing_bank_accounts WHERE user_id=$1', [reviewer]);
    expect((await client.queue(reviewer)).items[0].blocked).toBe('shared_bank_account'); expect(await approve([w])).toEqual({ approved: [], leftOut: [{ reference: w.reference, reason: 'shared_bank_account' }] });
    expect(await approve([w], second)).toMatchObject({ approved: [w.reference] });
    await q('UPDATE auth_financial_identities SET person_id=$2 WHERE user_id=$1', [second, `account:${owner}`]); await evidence.tick(); await worker.tick(); expect(submit).not.toHaveBeenCalled(); expect(await status(w.reference)).toBe('pending');
  });
  test('a bank link that appears after approval stops the payout', async () => {
    const w = await ask(); await evidence.tick(); await approve([w]);
    await q('INSERT INTO auth_financial_destinations(user_id,destination_key) SELECT $1,destination_key FROM auth_financial_destinations WHERE user_id=$2', [reviewer, owner]);
    await worker.tick(); expect(submit).not.toHaveBeenCalled(); expect(await status(w.reference)).toBe('pending');
  });
  test('above $100 two different admins must approve', async () => {
    balance = 20_000_000; const w = await ask(150); await evidence.tick(); await approve([w]); expect((await client.queue(second)).items[0]).toMatchObject({ reviews: 1, reviewersRequired: 2, approved: false, reviewedByYou: false });
    await approve([w]); await worker.tick(); expect(submit).not.toHaveBeenCalled(); await approve([w], second); await worker.tick(); expect(submit).toHaveBeenCalledTimes(1);
  });
  test('an approval waits while checks are down, and must be given again after 48 hours', async () => {
    const w = await ask(); await evidence.tick(); await approve([w]); await q('UPDATE financial_authority.runtime_readiness SET ready=false'); await worker.tick(); expect(submit).not.toHaveBeenCalled();
    await q("UPDATE financial_authority.intents SET reviews=jsonb_set(reviews,'{0,recordedAt}',to_jsonb((reviews->0->>'recordedAt')::bigint-$1::bigint))", [policy.approvalLifetimeMs + 1000]);
    await evidence.tick(); await worker.tick(); expect(submit).not.toHaveBeenCalled(); expect((await client.queue(reviewer)).items[0]).toMatchObject({ approved: false, reviews: 0 });
  });
  test('refusing returns the money once, keeps the reason from the owner and stops the payout', async () => {
    const w = await ask(); await evidence.tick(); await approve([w]); const reason = 'Clicks look automated';
    await Promise.all([ledger.refuse(reviewer, w.reference, reason), ledger.refuse(reviewer, w.reference, reason)]); expect(await wallet()).toEqual({ available: 50000, locked: 0 });
    await worker.tick(); expect(submit).not.toHaveBeenCalled(); expect(await q('SELECT refused_by,reason FROM billing_withdrawal_refusals')).toEqual([{ refused_by: reviewer, reason }]);
    const [mine] = await withdrawals.getUserWithdrawals(owner); expect(mine).toMatchObject({ status: 'cancelled', refused: true });
    expect(JSON.stringify([mine, await q('SELECT metadata,failure_reason FROM billing_transactions'), await q('SELECT detail FROM security_email_outbox')])).not.toContain(reason); expect(await emails()).toContain('withdrawal_refused');
    await expect(ledger.refuse(owner, w.reference, reason)).rejects.toThrow('your own');
  });
  test('cancelling and sending at the same time has one winner', async () => {
    const w = await ask(); await evidence.tick(); await approve([w]);
    const [cancelled] = await Promise.allSettled([ledger.cancel(owner, w.reference), worker.tick()]);
    if (cancelled.status === 'fulfilled') { expect(submit).not.toHaveBeenCalled(); expect(await wallet()).toEqual({ available: 50000, locked: 0 }); }
    else { expect(submit).toHaveBeenCalledTimes(1); expect(await wallet()).toEqual({ available: 45000, locked: 5000 }); }
  });

  // ── Sending ───────────────────────────────────────────────────────────────
  test('the naira amount follows the rate on the day; a bigger change asks the owner again', async () => {
    const a = await ask(50), b = await ask(60); await evidence.tick(); await approve([a, b]);
    await rate(985); await payouts.dispatch(owner, a.reference); expect(submit.mock.calls[0][1].amountKobo).toBe(4_925_000 - 7_500);
    await rate(970); expect(await payouts.dispatch(owner, b.reference)).toMatchObject({ confirmation: 'confirm_again' }); expect(submit).toHaveBeenCalledTimes(1);
    expect((await withdrawals.getUserWithdrawals(owner)).find(x => x.reference === b.reference)).toMatchObject({ status: 'pending', confirmAgain: true, canCancel: true }); expect(await emails()).toContain('withdrawal_confirm_again');
    expect((await client.queue(reviewer)).total).toBe(0); await rate(1000); await worker.tick(); expect(submit).toHaveBeenCalledTimes(1);
    await ledger.cancel(owner, b.reference); expect(await wallet()).toEqual({ available: 45000, locked: 5000 });
  });
  test.each([['a changed amount', "UPDATE billing_transactions SET amount_ngn_kobo=amount_ngn_kobo+1 WHERE type='wallet_withdraw'; UPDATE billing_withdrawal_requests SET amount_ngn_kobo=amount_ngn_kobo+1"], ['a tampered rate', 'UPDATE billing_exchange_rates SET usd_to_ngn=2000'],
    ['a new bank account', 'UPDATE billing_bank_accounts SET updated_at=now()'], ['a stopped account', "UPDATE users SET status='SUSPENDED' WHERE email='1@example.test'"], ['a password change', "UPDATE users SET password_hash='new' WHERE email='1@example.test'"]])('%s is refused by the gateway even if Billing tries to send it', async (_name, change) => {
    const w = await ask(); await evidence.tick(); await approve([w]); const intent = await ledger.dispatchIntent(owner, w.reference, true); await q(change);
    expect(await client.execute(intent)).toMatchObject({ state: 'held', reason: 'reservation_mismatch' }); expect(submit).not.toHaveBeenCalled();
  });
  test('a lost answer before sending reopens safely; a late copy of the old attempt can send nothing', async () => {
    const w = await ask(); await evidence.tick(); await approve([w]); const intent = await ledger.dispatchIntent(owner, w.reference, true);
    expect(await payouts.settle(owner, w.reference)).toMatchObject({ status: 'pending' }); expect(await client.execute(intent)).toMatchObject({ state: 'held' });
    expect(await client.release(w.reference, intent.attempt)).toMatchObject({ released: true }); expect(submit).not.toHaveBeenCalled(); await worker.tick(); expect(submit).toHaveBeenCalledTimes(1);
  });
  test('a payout that may have left is never sent again or returned; Paystack settles it', async () => {
    const w = await ask(); await evidence.tick(); await approve([w]); dropAnswer = '/execute'; await worker.tick(); dropAnswer = null;
    expect(submit).toHaveBeenCalledTimes(1); expect(await status(w.reference)).toBe('processing'); expect(await client.release(w.reference, 1)).toEqual({ released: false, state: 'submitted' });
    await expect(ledger.cancel(owner, w.reference)).rejects.toThrow(); await expect(ledger.refuse(reviewer, w.reference, 'too late')).rejects.toThrow();
    transfers[0].status = 'success'; await q("UPDATE billing_withdrawal_requests SET updated_at=now()-interval '3 minutes'"); await worker.tick(); expect(await status(w.reference)).toBe('completed'); expect(submit).toHaveBeenCalledTimes(1);
  });
  test('a provider timeout stays unknown, and a missing transfer blocks new payouts after two minutes', async () => {
    submit.mockRejectedValue(new Error('timeout')); const w = await ask(); await evidence.tick(); await approve([w]); await worker.tick(); expect(await status(w.reference)).toBe('processing');
    expect((await evidence.tick()).ready).toBe(true);
    await q("ALTER TABLE financial_authority.allocations DISABLE TRIGGER USER; UPDATE financial_authority.allocations SET allocated_at=now()-interval '3 minutes'; ALTER TABLE financial_authority.allocations ENABLE TRIGGER USER");
    expect(await evidence.tick()).toMatchObject({ ready: false, reasons: ['provider_unreconciled'] }); expect(submit).toHaveBeenCalledTimes(1);
  });
  test('a limit is freed once, only by the exact finished transfer', async () => {
    const w = await ask(); await evidence.tick(); await approve([w]); await worker.tick();
    const open = async () => (await q('SELECT outstanding,outcome FROM financial_authority.allocations'))[0]; expect(await open()).toEqual({ outstanding: true, outcome: null });
    transfers[0].status = 'success'; transfers[0].amount++; expect(await evidence.tick()).toMatchObject({ settled: 0, unmatched: 1 });
    transfers[0].amount--; expect((await evidence.tick()).settled).toBe(1); expect((await evidence.tick()).settled).toBe(0); expect(await open()).toEqual({ outstanding: false, outcome: 'success' });
    await expect(q('UPDATE financial_authority.allocations SET outstanding=true,outcome=NULL,settled_at=NULL')).rejects.toThrow('immutable');
    await expect(q("UPDATE financial_authority.intents SET payout='{}'")).rejects.toThrow('immutable'); await expect(q('UPDATE financial_authority.intents SET owner_proof=NULL')).rejects.toThrow('immutable');
  });

  // ── Identity, waits and emails ────────────────────────────────────────────
  test('the database creates the payout identity, and security changes start a wait that ends by itself', async () => {
    const user = randomUUID(), row = async () => (await q("SELECT person_id,active,recovery_cleared_at>now()+interval '47 hours' AS waits FROM auth_financial_identities WHERE user_id=$1", [user]))[0];
    await q("INSERT INTO users(id,email,status,password_hash) VALUES($1,'new@example.test','PENDING_VERIFICATION','a')", [user]); await q("UPDATE users SET status='ACTIVE' WHERE id=$1", [user]); expect(await q('SELECT 1 FROM auth_security_changes WHERE user_id=$1', [user])).toHaveLength(0);
    const add = (verified: boolean, number: string) => q("INSERT INTO billing_bank_accounts(user_id,bank_name,bank_code,account_number,account_name,recipient_code,is_verified) VALUES($1,'Bank','002',$2,'N','RCP_n1',$3)", [user, number, verified]);
    await add(false, '1'); expect(await row()).toBeUndefined(); await add(true, '2222222222'); expect(await row()).toEqual({ person_id: `account:${user}`, active: true, waits: false });
    expect((await q('SELECT destination_key FROM auth_financial_destinations WHERE user_id=$1', [user]))[0].destination_key).toBe(createHash('sha256').update(JSON.stringify(['NGN', '002', '2222222222'])).digest('hex'));
    await q("UPDATE users SET password_hash='b' WHERE id=$1", [user]); expect(await row()).toMatchObject({ active: true, waits: true });
    const early = randomUUID(); await q("INSERT INTO users(id,email,status,password_hash) VALUES($1,'early@example.test','ACTIVE','a')", [early]); await q("UPDATE users SET email='early2@example.test' WHERE id=$1", [early]);
    await q("INSERT INTO billing_bank_accounts(user_id,bank_name,bank_code,account_number,account_name,recipient_code,is_verified) VALUES($1,'Bank','002','3','N','RCP_n2',true)", [early]);
    expect((await q("SELECT recovery_cleared_at>now()+interval '47 hours' AS waits FROM auth_financial_identities WHERE user_id=$1", [early]))[0].waits).toBe(true);
  });
  test('bank account changes email the owner, and a used bank account cannot be removed', async () => {
    const banks = new BankAccountsService(db, { resolveAccount: async () => ({ account_name: 'Pat Owner' }), createTransferRecipient: async () => ({ recipient_code: 'RCP_new1' }) } as any);
    const added = await banks.addBankAccount({ userId: owner, accountNumber: '0009876543', bankCode: '002', bankName: 'Other Bank' }); await banks.deleteBankAccount(owner, added.id); expect(await emails()).toEqual(['bank_added', 'bank_removed']);
    expect(JSON.stringify(await q('SELECT detail FROM security_email_outbox'))).not.toContain('0009876543'); await ask(); await expect(banks.deleteBankAccount(owner, bank)).rejects.toThrow('cannot be removed');
  });
  test('saved emails are sent once, retried after a failure, and failed ones never block others', async () => {
    const sent: any[] = [], mailer = { sendSecurityNotice: jest.fn(async (to: string[], kind: string) => { if (kind === 'bank_added') return false; sent.push([to, kind]); return true; }) }, a = new SecurityEmailWorker(db, mailer as any), b = new SecurityEmailWorker(db, mailer as any);
    for (const [key, kind, userId] of [['1', 'bank_added', owner], ['2', 'password_changed', owner], ['2', 'password_changed', owner], ['3', 'withdrawal_checks_stopped', null]] as any[]) await schema.queueSecurityEmail(db, { key, kind, userId });
    await Promise.all([a.dispatch(), b.dispatch()]); expect(sent).toHaveLength(2); expect(sent).toEqual(expect.arrayContaining([[['1@example.test'], 'password_changed'], [policy.recipients, 'withdrawal_checks_stopped']]));
    expect(await q("SELECT state,attempts FROM security_email_outbox WHERE event_key='1'")).toEqual([{ state: 'queued', attempts: 1 }]); await a.dispatch(); expect(mailer.sendSecurityNotice).toHaveBeenCalledTimes(3);
    await q("UPDATE security_email_outbox SET next_attempt_at=now(),attempts=9 WHERE event_key='1'"); await a.dispatch(); expect(await q("SELECT state FROM security_email_outbox WHERE event_key='1'")).toEqual([{ state: 'failed' }]);
    expect(securityNoticeText('withdrawal_refused', { amountUsdCents: 5000 }).body).toContain('$50.00');
  });
  test('admins get one reminder a day, and a warning when the checks stop', async () => {
    const w = await ask(); await q("UPDATE billing_withdrawal_requests SET created_at=now()-interval '25 hours'"); (worker as any).startedAt = Date.now() - 11 * 60_000; await worker.tick(); await worker.tick();
    expect((await emails(reviewer)).filter(k => k === 'approval_reminder')).toHaveLength(1); expect((await emails(owner))).not.toContain('approval_reminder'); expect(await emails(null)).toEqual(['withdrawal_checks_stopped']);
    await q('DELETE FROM security_email_outbox'); await evidence.tick(); await approve([w]); await worker.tick(); expect(await emails(null)).toEqual([]); expect(await emails(reviewer)).toEqual([]);
  });

  // ── PLAN-0196 ─────────────────────────────────────────────────────────────
  const monitor = () => new FinancialAlertMonitor(pools.worker, new PostgresFinancialAuthority(pools.worker), { submit: jest.fn() }, 'test', Date.now, () => true);
  const hold = async (scope = 'environment:test') => (await q('SELECT active FROM financial_authority.holds WHERE scope=$1', [scope]))[0]?.active ?? false;
  const signed = (actor: string, action: AdminActionProof['action'], resource: string, requestId: string, issuedAt = Date.now(), lifetime = 29 * 60_000) => {
    const p: AdminActionProof = { keyId: deviceId(actor), actorId: actor, personId: person(actor), action, resource, requestId, issuedAt, expiresAt: issuedAt + (['unfreeze', 'resolve'].includes(action) ? lifetime : 200_000), signature: '' };
    p.signature = sign(null, adminActionMessage(p), devices[actor].key).toString('base64url'); return p; };
  const act = (actor: string, action: AdminActionProof['action'], resource: string, requestId: string = randomUUID(), issuedAt?: number, lifetime?: number) => client.actOnIncident(actor, signed(actor, action, resource, requestId, issuedAt, lifetime));
  const outage = async () => { await evidence.tick(); await q("UPDATE financial_authority.service_heartbeats SET observed_at=now()-interval '3 minutes' WHERE service='evidence'"); await monitor().tick(); };
  const healthyFor = (minutes: number) => q("UPDATE financial_authority.service_heartbeats SET healthy_since=now()-$1*interval '1 minute',observed_at=now() WHERE service='evidence'", [minutes]);
  const refusedAgo = (minutes: number) => q("UPDATE financial_authority.intents SET refused_at=now()-$1*interval '1 minute' WHERE refused_at IS NOT NULL", [minutes]);
  const settled = async () => { await q("UPDATE billing_withdrawal_requests SET updated_at=now()-interval '3 minutes'"); await worker.tick(); };

  test('an outage stop ends by itself after 5 healthy minutes and closes its incident', async () => {
    await outage(); expect(await hold()).toBe(true); await evidence.tick(); await monitor().tick(); expect(await hold()).toBe(true);
    await healthyFor(4.8); await monitor().tick(); expect(await hold()).toBe(true);
    await healthyFor(5.1); await monitor().tick(); await monitor().tick(); expect(await hold()).toBe(false); expect(await q('SELECT state FROM financial_authority.incidents')).toEqual([{ state: 'resolved' }]);
    expect(await q("SELECT event FROM financial_authority.audit WHERE event IN ('outage_ended','outage_stop_lifted') ORDER BY event")).toHaveLength(2); expect(await q("SELECT kind,audience FROM financial_authority.notices WHERE kind='withdrawals_resumed'")).toEqual([{ kind: 'withdrawals_resumed', audience: 'security' }]);
    expect((await evidence.tick()).ready).toBe(true);
  });
  test('an outage never ends or takes over a stop that needs two people', async () => {
    await evidence.tick(); await act(reviewer, 'freeze', 'environment:test'); await outage(); await evidence.tick(); await healthyFor(6); await monitor().tick();
    expect(await hold()).toBe(true); expect(await q('SELECT state FROM financial_authority.incidents')).toEqual([{ state: 'resolved' }]);
    await q("UPDATE financial_authority.holds SET active=false"); await outage(); transfers = [{ reference: 'not ours', amount: 1, currency: 'NGN', domain: 'test', status: 'success', transfer_code: 'TRF_9', recipient: {} }];
    await evidence.tick(); await healthyFor(6); await monitor().tick(); expect(await hold()).toBe(true); expect(await q("SELECT event->>'kind' AS kind FROM financial_authority.incidents WHERE state<>'resolved'")).toEqual([{ kind: 'unmatched_outflow' }]);
    await expect(pools.worker.query("UPDATE financial_authority.incidents SET state='resolved'")).rejects.toThrow('permission denied');
  });
  test('after a long outage the checks look back to when they last ran, so money that left meanwhile keeps the stop', async () => {
    await evidence.tick(); await q("UPDATE financial_authority.service_heartbeats SET observed_at=now()-interval '40 hours' WHERE service='evidence'"); await monitor().tick(); expect(await hold()).toBe(true);
    const seen: number[] = [], provider = (evidence as any).provider, list = provider.transfersSince.bind(provider); provider.transfersSince = (from: number) => { seen.push(from); return list(from); };
    try { await evidence.tick(); await evidence.tick(); } finally { provider.transfersSince = list; }
    // The second check still looks back that far, because the outage is still open.
    expect(seen).toHaveLength(2); for (const from of seen) expect(from).toBeLessThan(Date.now() - 40 * 3600_000);
    await healthyFor(6); await monitor().tick(); expect(await hold()).toBe(false);
  });
  test('a new stop made while a lift is being applied wins', async () => {
    await evidence.tick(); await act(reviewer, 'freeze', 'environment:test'); const id = randomUUID(); await act(reviewer, 'unfreeze', 'environment:test', id);
    const operations = new FinancialIncidentOperations(pools.gateway as any), apply = operations.act.bind(operations);
    operations.act = async (...args: any[]) => { operations.act = apply; await operations.submit(signed(second, 'freeze', 'environment:test', randomUUID())); return (apply as any)(...args); };
    expect(await operations.submit(signed(second, 'unfreeze', 'environment:test', id))).toEqual({ state: 'refused', reason: 'changed' }); expect(await hold()).toBe(true);
  });
  test('an administrator stop cannot be lifted while the checks are down', async () => {
    await evidence.tick(); await act(reviewer, 'freeze', 'environment:test'); await outage(); await q("UPDATE financial_authority.service_heartbeats SET observed_at=now()-interval '31 seconds' WHERE service='evidence'");
    expect(await act(reviewer, 'unfreeze', 'environment:test')).toEqual({ state: 'refused', reason: 'cause_still_open' }); expect(await hold()).toBe(true);
  });
  test('a low Paystack balance starts nothing, warns once a day, and the payout goes out after a top-up', async () => {
    const w = await ask(); await evidence.tick(); await approve([w]); balance = 4_999_999; await worker.tick(); (worker as any).retryAt.clear(); await worker.tick();
    expect(submit).not.toHaveBeenCalled(); expect(await status(w.reference)).toBe('pending'); expect(await q("SELECT 1 FROM financial_authority.notices WHERE kind='paystack_balance_low'")).toHaveLength(1); expect((await client.securityStatus(reviewer, null)).lowBalanceSince).not.toBeNull();
    balance = 5_000_000; (worker as any).retryAt.clear(); await evidence.tick(); await worker.tick(); expect(submit).toHaveBeenCalledTimes(1); expect((await client.securityStatus(reviewer, null)).lowBalanceSince).toBeNull();
  });
  test('a transfer Paystack clearly refused comes back once, after 10 minutes, and never stops or repeats a payout', async () => {
    submit.mockRejectedValueOnce(new ProviderRefusedError('refused')); const w = await ask(); await evidence.tick(); await approve([w]); await worker.tick(); expect(submit).toHaveBeenCalledTimes(1);
    expect(await evidence.tick()).toMatchObject({ ready: true, settled: 0 }); await settled(); expect(await status(w.reference)).toBe('processing'); expect(await wallet()).toEqual({ available: 45000, locked: 5000 });
    await expect(q("UPDATE financial_authority.allocations SET outstanding=false,outcome='not_sent',settled_at=now()")).rejects.toThrow('10 minutes');
    await refusedAgo(9); expect((await evidence.tick()).settled).toBe(0); await refusedAgo(11); expect(await evidence.tick()).toMatchObject({ ready: true, settled: 1 }); expect((await evidence.tick()).settled).toBe(0);
    await Promise.all([settled(), ledger.returnNotSent(w.reference, 1)]); await settled(); expect(await status(w.reference)).toBe('failed'); expect(await wallet()).toEqual({ available: 50000, locked: 0 }); expect(await emails()).toContain('withdrawal_returned');
    const intent = { userId: owner, reference: w.reference, attempt: 2, authorityDigest: w.digest }; await expect(client.execute(intent)).resolves.toMatchObject({ state: 'held' }); expect(submit).toHaveBeenCalledTimes(1);
    const next = await ask(60); await evidence.tick(); await approve([next]); await worker.tick(); expect(submit).toHaveBeenCalledTimes(2);
    // Paid after all: money out without an approval.
    transfers.push({ reference: w.reference, amount: 4_992_500, currency: 'NGN', domain: 'test', status: 'success', transfer_code: 'TRF_7', recipient: { recipient_code: 'RCP_o1' } }); expect(await evidence.tick()).toMatchObject({ unmatched: 1 }); expect(await hold()).toBe(true);
  });
  test('a refused transfer that Paystack still knows, or cannot answer about, returns nothing', async () => {
    submit.mockRejectedValueOnce(new ProviderRefusedError('refused')); const w = await ask(); await evidence.tick(); await approve([w]); await worker.tick(); await refusedAgo(20);
    // The lookup says missing, but the list shows it. An entry with another case is found only in the list.
    const found = { reference: w.reference, amount: 4_992_500, currency: 'NGN', domain: 'test', status: 'pending', transfer_code: 'TRF_8', recipient: { recipient_code: 'RCP_o1' } };
    transfers = [found]; jest.spyOn(transfers, 'find').mockReturnValue(undefined); expect(await evidence.tick()).toMatchObject({ ready: false, settled: 0 }); await evidence.tick();
    expect(await q("SELECT 1 FROM financial_authority.notices WHERE kind='payout_unconfirmed'")).toHaveLength(1); expect((await client.securityStatus(reviewer, null)).unconfirmedPayouts).toBe(1);
    await settled(); expect(await wallet()).toEqual({ available: 45000, locked: 5000 });
    transfers = [{ ...found, status: 'success' }]; expect((await evidence.tick()).settled).toBe(1); await settled(); expect(await status(w.reference)).toBe('completed'); expect((await client.securityStatus(reviewer, null)).unconfirmedPayouts).toBe(0);
  });
  test('a failed transfer returns the full amount once', async () => {
    const w = await ask(); await evidence.tick(); await approve([w]); await worker.tick(); transfers[0].status = 'failed'; await Promise.all([ledger.complete(w.reference, paid(w.reference, 'failed')), ledger.complete(w.reference, paid(w.reference, 'failed'))]);
    expect(await wallet()).toEqual({ available: 50000, locked: 0 }); expect((await evidence.tick()).settled).toBe(1);
  });
  test('after a recent change one admin is enough up to $25 a day, counting everything sent that day', async () => {
    await q("UPDATE billing_bank_accounts SET updated_at=now()-interval '2 days'"); const a = await ask(20), b = await ask(10), c = await ask(26); await evidence.tick();
    const items = Object.fromEntries((await client.queue(reviewer)).items.map((i: any) => [i.reference, [i.reviewersRequired, i.recentChange]])); expect(items).toEqual({ [a.reference]: [1, true], [b.reference]: [1, true], [c.reference]: [2, true] });
    await approve([a, b, c]); await worker.tick(); expect(submit).toHaveBeenCalledTimes(1); await evidence.tick(); expect((await client.queue(second)).items.map((i: any) => i.reviewersRequired)).toEqual([2, 2]);
    await approve([b], second); (worker as any).retryAt.clear(); await worker.tick(); expect(submit).toHaveBeenCalledTimes(2);
  });
  test('two different people lift a stop within 30 minutes, and lifting closes the problem behind it', async () => {
    transfers = [{ reference: 'not ours', amount: 1, currency: 'NGN', domain: 'test', status: 'success', transfer_code: 'TRF_9', recipient: {} }]; await evidence.tick(); const id = randomUUID();
    expect(await act(reviewer, 'unfreeze', 'environment:test', id)).toEqual({ state: 'recorded' }); expect(await act(reviewer, 'unfreeze', 'environment:test', id)).toEqual({ state: 'recorded' });
    expect(await q("SELECT actor_id,audience FROM financial_authority.notices WHERE kind='withdrawals_lift_requested'")).toEqual([{ actor_id: second, audience: 'actor' }]);
    expect(await act(second, 'unfreeze', 'environment:test')).toEqual({ state: 'refused', reason: 'already_requested' });
    // Two accounts of one person are one approval.
    await q("SET session_replication_role=replica; UPDATE financial_authority.admin_devices SET person_id='person-2'; UPDATE financial_authority.platform_admins SET person_id='person-2'; RESET session_replication_role");
    const same = signed(second, 'unfreeze', 'environment:test', id); const twin = { ...same, personId: 'person-2' }; twin.signature = sign(null, adminActionMessage(twin), devices[second].key).toString('base64url'); expect(await client.actOnIncident(second, twin)).toEqual({ state: 'recorded' });
    await q("SET session_replication_role=replica; UPDATE financial_authority.admin_devices SET person_id='person-3' WHERE actor_id=$1::text; RESET session_replication_role".replace('$1::text', "'" + second + "'")); await evidence.tick();
    await q('DELETE FROM financial_authority.pending_admin_actions'); expect(await act(reviewer, 'unfreeze', 'environment:test', id)).toEqual({ state: 'recorded' });
    expect(await act(second, 'unfreeze', 'environment:test', id)).toEqual({ state: 'applied' }); expect(await act(second, 'unfreeze', 'environment:test', id)).toEqual({ state: 'applied' });
    expect(await hold()).toBe(false); expect(await q('SELECT state FROM financial_authority.incidents')).toEqual([{ state: 'resolved' }]); expect((await evidence.tick()).ready).toBe(true);
  });
  test('a late second approval, a cause that is still there or a new problem does not lift a stop', async () => {
    await evidence.tick(); await act(reviewer, 'freeze', 'environment:test'); const id = randomUUID();
    await act(reviewer, 'unfreeze', 'environment:test', id, Date.now() - 29 * 60_000, 29 * 60_000 + 300); await new Promise(done => setTimeout(done, 400));
    expect(await act(second, 'unfreeze', 'environment:test', id)).toEqual({ state: 'recorded' }); expect(await hold()).toBe(true); await expect(act(second, 'unfreeze', 'environment:test', randomUUID(), Date.now(), 31 * 60_000)).rejects.toThrow();
    transfers = [{ reference: 'not ours', amount: 1, currency: 'NGN', domain: 'test', status: 'success', transfer_code: 'TRF_9', recipient: {} }]; await evidence.tick();
    expect(await act(reviewer, 'unfreeze', 'environment:test', id)).toEqual({ state: 'refused', reason: 'changed' }); expect(await hold()).toBe(true); expect(await q('SELECT 1 FROM financial_authority.pending_admin_actions')).toHaveLength(0);
    await q("DELETE FROM financial_authority.alert_deliveries; DELETE FROM financial_authority.incidents; DELETE FROM financial_authority.holds"); transfers = []; await outage(); await evidence.tick(); await q("UPDATE financial_authority.service_heartbeats SET observed_at=now()-interval '31 seconds' WHERE service='evidence'");
    expect(await act(reviewer, 'unfreeze', 'environment:test')).toEqual({ state: 'refused', reason: 'cause_still_open' });
  });
  test('every Billing administrator sees the stop and the log, but only their own reminders and nothing private', async () => {
    const service = new AdminSecurityService(db, client), viewer = randomUUID(); await q("INSERT INTO users(id,email,status) VALUES($1,'viewer@example.test','ACTIVE')", [viewer]);
    const w = await ask(); await outage(); await evidence.tick(); await approve([w]); await act(reviewer, 'unfreeze', 'environment:test');
    await schema.queueSecurityEmail(db, { key: 'x1', kind: 'admin_password_changed', userId: null }); await schema.queueSecurityEmail(db, { key: 'x2', kind: 'password_changed', userId: owner });
    await q("UPDATE financial_authority.alert_deliveries SET state='failed' WHERE recipient=$1", [policy.recipients[0]]);
    const seen = await service.status(viewer); expect(seen).toMatchObject({ available: true, urgent: 1, stops: [{ scope: 'environment:test', cause: 'protection_outage', causeOpen: false, seenBy: null, lift: { people: [{ you: false, name: '2@example.test' }] } }], you: { canReview: false, keyIds: [], personId: null } });
    expect(seen.setup.find(p => p.you)).toMatchObject({ permission: false, twoStep: false, computer: false, readyAt: null }); expect(seen.setup.filter(p => p.permission && p.readyAt)).toHaveLength(2); await expect(client.incidents(viewer)).rejects.toThrow();
    const log = await service.notifications(viewer, 'all', null), kinds = log.entries.map(e => e.kind); expect(log.complete).toBe(true);
    expect(kinds).toEqual(expect.arrayContaining(['protection_outage', 'withdrawals_lift_requested', 'payouts_approved', 'admin_password_changed', 'device_registered'])); expect(kinds).not.toContain('approval_needed'); expect(kinds).not.toContain('password_changed'); expect([...log.entries.map(e => e.at)].sort().reverse()).toEqual(log.entries.map(e => e.at));
    expect((await service.notifications(viewer, 'failed', null)).entries).toMatchObject([{ kind: 'protection_outage', failed: 1, securityAddresses: 2 }]); expect((await service.notifications(viewer, 'action', null)).entries.map(e => e.kind).sort()).toEqual(['protection_outage', 'withdrawals_lift_requested']);
    expect((await service.notifications(reviewer, 'all', null)).entries).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'approval_needed', emailed: ['You'], open: true })]));
    for (const text of [JSON.stringify(seen), JSON.stringify(log)]) for (const secret of ['0001234567', 'signature', deviceId(reviewer), w.reference, ...codes, '1@example.test']) expect(text).not.toContain(secret);
    expect(seen.newCount).toBe(log.entries.length); await service.markRead(viewer, log.entries[0].at); await service.markRead(viewer, log.entries[3].at); expect((await service.status(viewer)).newCount).toBe(0); expect((await service.status(second)).newCount).toBeGreaterThan(0);
    await service.markRead(viewer, '2999-01-01T00:00:00.000000Z'); await schema.queueSecurityEmail(db, { key: 'x3', kind: 'admin_two_step_off', userId: null }); expect((await service.status(viewer)).newCount).toBe(1);
    process.env.FINANCIAL_AUTHORITY_URL = ''; try { expect(await service.status(viewer)).toMatchObject({ available: false }); expect(await service.notifications(viewer, 'all', null)).toMatchObject({ complete: false }); } finally { process.env.FINANCIAL_AUTHORITY_URL = 'https://gateway.invalid'; }
  });

  // ── Independent checks (from PLAN-0187) ───────────────────────────────────
  test('each login has only its own access', async () => {
    const denied = async (role: string, sql: string) => expect(pools[role].query(sql)).rejects.toThrow('permission denied');
    for (const table of ['assessments', 'platform_admins', 'runtime_readiness', 'admin_devices', 'service_heartbeats']) await denied('gateway', `DELETE FROM financial_authority.${table}`);
    await denied('gateway', "UPDATE financial_authority.allocations SET outstanding=false"); await denied('gateway', "INSERT INTO financial_authority.service_heartbeats VALUES('evidence',now())");
    await denied('worker', "UPDATE financial_authority.intents SET state='started'"); await denied('worker', "UPDATE financial_authority.intents SET reviews='[]'"); await denied('worker', "INSERT INTO financial_authority.admin_devices VALUES('k','a','p','x',true)"); await denied('worker', "INSERT INTO financial_authority.used_nonces VALUES('n','r',now())");
    await denied('provisioner', 'SELECT * FROM financial_authority.intents'); await denied('reader', 'UPDATE billing_wallets SET balance_usd_cents=0'); await denied('reader', 'DELETE FROM auth_financial_destinations');
    await expect(assertLimitedRole(pools.worker, ['intents', 'used_nonces', 'admin_devices', 'admin_action_receipts', 'workload_nonces'].map(t => [`financial_authority.${t}`, 'INSERT,UPDATE,DELETE,TRUNCATE'] as const))).resolves.toBeUndefined();
    await expect(assertLimitedRole(pools.gateway, [['financial_authority.intents', 'INSERT,UPDATE,DELETE,TRUNCATE']])).rejects.toThrow('Unexpected write'); await expect(assertLimitedRole(admin, [])).rejects.toThrow('Privileged');
  });
  test.each([['a removed role', "UPDATE platform_user_role_grants SET state='revoked'"], ['a suspended account', "UPDATE users SET status='SUSPENDED' WHERE id<>'11111111-1111-4111-8111-111111111111'"],
    ['access removed and given again', 'UPDATE platform_user_role_grants SET valid_from=now()'], ['a new authenticator', 'UPDATE mfa_devices SET confirmed_at=now()'], ['a held identity', 'UPDATE auth_financial_identities SET active=false'], ['a password change', "UPDATE users SET password_hash='x'"]])('%s stops reviewers at the next check', async (_name, change) => {
    await evidence.tick(); expect(await q('SELECT 1 FROM financial_authority.platform_admins WHERE active')).toHaveLength(2);
    await q(change); expect(await evidence.tick()).toMatchObject({ ready: false, reasons: ['no_reviewer_ready'] }); expect(await q('SELECT 1 FROM financial_authority.platform_admins WHERE active')).toHaveLength(0);
  });
  test('PLAN-0220: the gateway refuses an early computer until both it and the access are 48 hours old', async () => {
    const w = await ask(), access = (ago: string) => q(`UPDATE platform_user_role_grants SET state='active',valid_from=now()-interval '${ago}' WHERE user_id=$1`, [reviewer]);
    const usable = (when: string) => q(`SET session_replication_role=replica; UPDATE financial_authority.admin_devices SET usable_from=now()${when} WHERE actor_id='${reviewer}'; RESET session_replication_role`);
    // A real authenticator proof from when Ada could approve. Only the access or the computer changes below.
    await evidence.tick(); const { begun, proof } = await stepUp([w]), body = () => ({ covered: begun.items.map((i: any) => i.digest), stepUp: proof, items: [{ reference: w.reference, proof: deviceProof(w.digest, reviewer) }] });
    const refused = async () => {
      await evidence.tick(); expect((await client.computers(reviewer)).canReview).toBe(false); await expect(client.approve(reviewer, body())).rejects.toThrow('unavailable'); await expect(stepUp([w])).rejects.toThrow(); await expect(client.queue(reviewer)).rejects.toThrow(); await expect(act(reviewer, 'freeze', 'global')).rejects.toThrow();
      await worker.tick(); expect(submit).not.toHaveBeenCalled(); expect((await q('SELECT reviews FROM financial_authority.intents'))[0].reviews).toEqual([]);
    };
    const setupOf = async () => (await new AdminSecurityService(db, client).status(reviewer)).setup.find(p => p.you)!;
    // Registered first, access later: the access decides.
    await usable("-interval '9 days'"); await access('0 hours'); await refused(); expect(Date.parse((await setupOf()).readyAt!) - Date.now()).toBeGreaterThan(47 * 3_600_000);
    await access('47 hours 59 minutes'); await refused();
    await q("UPDATE platform_user_role_grants SET state='revoked' WHERE user_id=$1", [reviewer]); await refused(); expect((await setupOf())).toMatchObject({ permission: false, computer: true, readyAt: null }); await access('0 hours'); await refused();
    // Access first, registered later: the computer decides.
    await access('9 days'); await usable("+interval '1 minute'"); await evidence.tick(); expect(await client.computers(reviewer)).toMatchObject({ keyIds: [], canReview: true });
    expect(await client.approve(reviewer, body())).toEqual({ approved: [], leftOut: [{ reference: w.reference, reason: 'computer_not_registered' }] });
    await usable("-interval '1 minute'"); await access('48 hours 1 minute'); await evidence.tick(); expect(await approve([w])).toEqual({ approved: [w.reference], leftOut: [] }); expect(Date.parse((await setupOf()).readyAt!)).toBeLessThan(Date.now());
  });
  test('PLAN-0220: an approval stops counting when access is removed and given again before the money is sent', async () => {
    const w = await ask(); await evidence.tick(); expect((await approve([w])).approved).toHaveLength(1); await q('UPDATE platform_user_role_grants SET valid_from=now() WHERE user_id=$1', [reviewer]);
    await evidence.tick(); await worker.tick(); expect(submit).not.toHaveBeenCalled(); expect((await client.queue(second)).items[0]).toMatchObject({ approved: false, reviews: 0 });
  });
  test('too much money at Paystack holds approved payouts, and the admin sees why', async () => {
    balance = 301_000_000; const w = await ask(); await evidence.tick(); await approve([w]); await worker.tick(); expect(submit).not.toHaveBeenCalled(); expect((await client.queue(reviewer)).items[0]).toMatchObject({ approved: true, reason: 'limit_reached' });
  });
  test('an unknown transfer raises one RED incident and freezes until two people unfreeze', async () => {
    transfers = [{ reference: 'not ours', amount: 1, currency: 'NGN', domain: 'test', status: 'success', transfer_code: 'TRF_9', recipient: {} }];
    expect(await evidence.tick()).toMatchObject({ ready: false, unmatched: 1 }); await evidence.tick();
    const incidents = await q('SELECT id,severity FROM financial_authority.incidents'); expect(incidents).toHaveLength(1); expect(incidents[0].severity).toBe('RED');
    const act = (actor: string, action: AdminActionProof['action'], resource: string, requestId: string) => {
      const now = Date.now(), p: AdminActionProof = { keyId: deviceId(actor), actorId: actor, personId: person(actor), action, resource, requestId, issuedAt: now, expiresAt: now + 200_000, signature: '' };
      p.signature = sign(null, adminActionMessage(p), devices[actor].key).toString('base64url'); return call('/internal/v1/incidents/act', { userId: actor, proof: p }); };
    const resolveId = randomUUID(), unfreeze = randomUUID();
    expect(await act(reviewer, 'acknowledge', incidents[0].id, randomUUID())).toEqual({ state: 'applied' });
    expect(await act(reviewer, 'resolve', incidents[0].id, resolveId)).toEqual({ state: 'recorded' }); expect(await act(second, 'resolve', incidents[0].id, resolveId)).toEqual({ state: 'applied' });
    expect(await act(reviewer, 'unfreeze', 'environment:test', unfreeze)).toEqual({ state: 'recorded' }); expect(await act(reviewer, 'unfreeze', 'environment:test', unfreeze)).toEqual({ state: 'recorded' });
    await expect(act(second, 'unfreeze', 'environment:live', unfreeze)).rejects.toThrow('mismatch'); expect((await evidence.tick()).reasons).toEqual(['frozen']);
    expect(await act(second, 'unfreeze', 'environment:test', unfreeze)).toEqual({ state: 'applied' }); expect(await evidence.tick()).toMatchObject({ ready: true, unmatched: 0 });
    expect(await act(second, 'freeze', 'global', randomUUID())).toEqual({ state: 'applied' }); expect((await evidence.tick()).reasons).toEqual(['frozen']);
    const mails: any[] = [], notices = new FinancialNoticeWorker(pools.worker, { submit: async m => { mails.push(m); return 'ok' as any; } }, async id => `${id.slice(0, 1)}@example.test`, 'test'); await notices.tick(); await notices.tick();
    expect(mails.filter(m => m.subject === '[Test] CrimFig: Withdrawals frozen')).toHaveLength(1); expect(mails.filter(m => m.subject.includes('allowed again'))).toHaveLength(1); expect(mails.filter(m => m.subject.includes('computer registered'))).toHaveLength(4);
    await expect(call('/internal/v1/incidents/overview', { userId: owner })).rejects.toThrow('Reviewer');
  });
  test('a provider outage writes nothing new, and a stopped alert process or stopped checks hold payouts', async () => {
    await evidence.tick(); const before = await q('SELECT observed_at FROM financial_authority.runtime_readiness'); providerDown = true; await expect(evidence.tick()).rejects.toThrow(); expect(await q('SELECT observed_at FROM financial_authority.runtime_readiness')).toEqual(before); providerDown = false;
    await q("UPDATE financial_authority.service_heartbeats SET observed_at=now()-interval '31 seconds' WHERE service='alerts'"); expect((await evidence.tick()).reasons).toEqual(['alerts_unavailable']);
    const send = jest.fn(), monitor = new FinancialAlertMonitor(pools.worker, new PostgresFinancialAuthority(pools.worker), { submit: send }, 'test', Date.now, () => true); await monitor.tick(); expect((await evidence.tick()).ready).toBe(true);
    await q("UPDATE financial_authority.service_heartbeats SET observed_at=now()-interval '3 minutes' WHERE service='evidence'"); await monitor.tick(); expect(await q('SELECT severity FROM financial_authority.incidents')).toEqual([{ severity: 'HIGH' }]); expect((await evidence.tick()).reasons).toEqual(['frozen']);
  });
  test('each service can reach only its own gateway routes', async () => {
    for (const [path, role] of [['provider/request', 'evidence'], ['provider/observe', 'billing'], ['withdrawals/approve', 'auth'], ['withdrawals/challenge', 'billing'], ['withdrawals/challenge-batch', 'billing'], ['withdrawals/ready', 'evidence'], ['withdrawals/authorize', 'billing'], ['withdrawals/review', 'billing']]) await expect(call(`/internal/v1/${path}`, {}, role)).rejects.toThrow('scope');
    await expect(call('/internal/v1/provider/observe', { kind: 'verify', reference: '../transfer' }, 'evidence')).rejects.toThrow('denied'); expect(policy.releasedEnvironments).toEqual(['test']);
  });
});
