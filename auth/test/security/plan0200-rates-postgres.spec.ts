import { randomUUID } from 'crypto';
import { getTableConfig, PgDialect } from 'drizzle-orm/pg-core';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { ForbiddenException, Logger } from '@nestjs/common';
import * as schema from '@crimfig/database/schema';
import { CrimfigRateService } from '../../../api/billing-api/src/modules/exchange-rate/crimfig-rate.service';
import { AdminExchangeRateController } from '../../../api/billing-api/src/modules/exchange-rate/admin-exchange-rate.controller';
import { ExchangeRateService } from '../../../api/billing-api/src/modules/exchange-rate/exchange-rate.service';
import { WalletService } from '../../../api/billing-api/src/modules/wallet/wallet.service';
import { EmailService } from '../../src/modules/email/email.service';
import { AdminSecurityService } from '../../../api/billing-api/src/modules/withdrawals/admin-security.service';
import { moneyActionDigest } from '@crimfig/shared';
import { providerRow } from './crimfig-rate.fixture';

jest.mock('../../src/config/config', () => ({ config: { NODE_ENV: 'production', APP: {}, EMAIL: {}, JWT: {} } }));
const run = process.env.PLAN0009_PG_URL ? describe : describe.skip;
run('PLAN-0200 rates, limits and late payments on real PostgreSQL', () => {
  const model = 'plan0200_model', KEY = 'fixture-provider-key', owner = randomUUID(), admin = randomUUID(), second = randomUUID();
  let pool: Pool, db: any, fetcher: jest.SpyInstance, rates: CrimfigRateService, wallet: WalletService, checkouts: jest.Mock;
  const logs: string[] = [], q = async (text: string, values: unknown[] = []) => (await pool.query(text, values)).rows;
  const copy = () => new CrimfigRateService(db, new ExchangeRateService(db));
  const answer = (mid: number, updatedAt = Date.now() - 1000) => Response.json(providerRow(mid, updatedAt).rawMainResponse);
  const saved = () => q("SELECT usd_to_ngn::float8 AS mid,refused_reason FROM billing_exchange_rates WHERE source='monierate' ORDER BY fetched_at");
  /** Lets the next request go without waiting real minutes. */
  const later = (minutes: number) => q("UPDATE billing_rate_checks SET attempted_at=attempted_at-$1*interval '1 minute'", [minutes]);
  const rate = (mid: number, change: object = {}) => db.insert(schema.billingExchangeRates).values({ source: 'monierate', ...providerRow(mid), fetchedAt: new Date(), ...change });
  const official = async () => { await q("INSERT INTO billing_exchange_rates(usd_to_ngn,source,raw_main_response,fetched_at) VALUES(1400,'exchangerate_api',$1,now())", [{ result: 'success', base_code: 'USD', rates: { NGN: 1400 }, time_last_update_unix: Math.floor(Date.now() / 1000) - 60 }]); };
  const BUY = (mid: number) => mid * 1.015, HOUR = 3_600_000;
  beforeAll(async () => {
    const url = new URL(process.env.PLAN0009_PG_URL!);
    if (url.hostname !== '127.0.0.1' || !['25432', '25444', '25452'].includes(url.port) || url.pathname !== '/plan0009_test' || url.username !== 'plan0009test') throw Error('Refusing non-disposable database');
    pool = new Pool({ connectionString: url.href, max: 10, options: `-c search_path=${model}` }); db = drizzle(pool, { schema }); await q(`CREATE SCHEMA ${model}`);
    const tables = [schema.users, schema.billingExchangeRates, schema.billingRateChecks, schema.billingWallets, schema.billingTransactions, schema.billingProviderEvents, schema.billingSavedCards, schema.securityEmails, schema.adminActionConfirmations, schema.financialIdentities, schema.billingRateProposals] as any[], known = tables.map(getTableName);
    const literal = (value: any) => value?.queryChunks ? new PgDialect().sqlToQuery(value).sql : typeof value === 'object' ? `'${JSON.stringify(value)}'` : typeof value === 'string' ? `'${value}'` : String(value);
    for (const [name, values] of new Map(tables.flatMap(t => Object.values(getTableColumns(t)) as any[]).filter(c => c.enum).map(c => [c.enum.enumName, c.enum.enumValues]))) await q(`CREATE TYPE "${name}" AS ENUM (${values.map((v: string) => `'${v}'`).join(',')})`);
    for (const table of tables) {
      const info = getTableConfig(table), parts = info.columns.map((c: any) => `"${c.name}" ${c.getSQLType()}${c.primary ? ' PRIMARY KEY' : ''}${c.notNull ? ' NOT NULL' : ''}${c.isUnique ? ' UNIQUE' : ''}${c.default === undefined ? '' : ` DEFAULT ${literal(c.default)}`}`);
      for (const u of info.uniqueConstraints) parts.push(`UNIQUE(${u.columns.map(c => `"${c.name}"`).join(',')})`);
      for (const fk of info.foreignKeys) { const r = fk.reference(); if (known.includes(getTableName(r.foreignTable))) parts.push(`FOREIGN KEY ("${r.columns[0].name}") REFERENCES "${getTableName(r.foreignTable)}"("${r.foreignColumns[0].name}")`); }
      await q(`CREATE TABLE "${info.name}" (${parts.join(',')})`);
    }
    await q("CREATE TABLE platform_roles(key text PRIMARY KEY,scopes text[]);CREATE TABLE platform_user_role_grants(user_id uuid,role_key text,scope text,state text DEFAULT 'active',valid_from timestamptz DEFAULT now(),expires_at timestamptz);INSERT INTO platform_roles VALUES('super_admin','{billing}');CREATE UNIQUE INDEX ON billing_rate_proposals(status) WHERE status='waiting'");
    for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, level).mockImplementation((...parts: unknown[]) => { logs.push(parts.join(' ')); });
  }, 30_000);
  beforeEach(async () => {
    process.env.MONIERATE_API_KEY = KEY; logs.length = 0;
    await q('TRUNCATE users,billing_exchange_rates,billing_rate_checks,billing_provider_events,security_email_outbox,admin_action_confirmations,platform_user_role_grants CASCADE');
    for (const id of [admin, second]) await q("INSERT INTO platform_user_role_grants(user_id,role_key,scope) VALUES($1,'super_admin','billing')", [id]);
    for (const [id, name] of [[owner, 'owner'], [admin, 'admin'], [second, 'second']]) await q("INSERT INTO users(id,email,status,is_email_verified) VALUES($1,$2,'ACTIVE',true)", [id, `${name}@example.test`]);
    await official();
    fetcher = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => answer(1480));
    rates = copy(); checkouts = jest.fn(async (input: any) => ({ reference: input.reference, authorization_url: 'https://checkout.paystack.com/x', access_code: 'x' }));
    wallet = new WalletService(db, rates, { paymentDomain: () => 'test', assertFundingConfiguration: () => undefined, initializeTransaction: checkouts } as any);
  });
  afterEach(() => { fetcher.mockRestore(); delete process.env.MONIERATE_API_KEY; });
  afterAll(async () => { jest.restoreAllMocks(); await pool?.query(`DROP SCHEMA IF EXISTS ${model} CASCADE`); await pool?.end(); });
  const fund = (amountUsd: number, requestId: string = randomUUID()) => wallet.initializeFunding({ userId: owner, userEmail: 'owner@example.test', amountUsd, requestId });
  const pay = async (reference: string, paidMsAgo = 0) => { const [t] = await q('SELECT id,amount_ngn_kobo FROM billing_transactions WHERE reference=$1', [reference]);
    return { id: t.id as string, proof: { reference, status: 'success', currency: 'NGN', domain: 'test', amount: t.amount_ngn_kobo, paid_at: new Date(Date.now() - paidMsAgo).toISOString(), metadata: { transactionId: t.id, userId: owner }, customer: { email: 'owner@example.test' } } }; };
  const cents = async () => (await q('SELECT balance_usd_cents AS c FROM billing_wallets WHERE user_id=$1', [owner]))[0]?.c ?? 0;

  test('about 4 paid requests a day, however many copies and visitors there are', async () => {
    await Promise.all(Array.from({ length: 12 }, () => copy().forVisitor())); expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0]; expect(url).toBe('https://api.monierate.com/core/rates/latest.json?base=USD&quote=NGN&market=parallel'); expect(init.headers.api_key).toBe(KEY);
    await later(359); await Promise.all([copy().forVisitor(), copy().forPayer(), rates.refresh(6 * HOUR)]); expect(fetcher).toHaveBeenCalledTimes(1);
    await later(1.1); await copy().forVisitor(); expect(fetcher).toHaveBeenCalledTimes(1); await Promise.all([rates.refresh(6 * HOUR), copy().refresh(6 * HOUR)]); expect(fetcher).toHaveBeenCalledTimes(2);
    // A refused rate is an answer. Only a failed request is tried again sooner, after 2 hours.
    fetcher.mockImplementation(async () => answer(1000)); await later(361); await rates.refresh(6 * HOUR); await later(121); await rates.refresh(6 * HOUR); expect(fetcher).toHaveBeenCalledTimes(3);
    fetcher.mockImplementation(async () => new Response('', { status: 500 })); await later(240); await expect(rates.refresh(6 * HOUR)).rejects.toThrow(); await later(119); await rates.refresh(6 * HOUR); expect(fetcher).toHaveBeenCalledTimes(4); await later(1.1); await expect(rates.refresh(6 * HOUR)).rejects.toThrow(); expect(fetcher).toHaveBeenCalledTimes(5);
  });
  test('no key, or no official rate to check against, makes no paid request', async () => {
    delete process.env.MONIERATE_API_KEY; await rates.forVisitor(); process.env.MONIERATE_API_KEY = KEY; await q("DELETE FROM billing_exchange_rates"); fetcher.mockImplementation(async () => new Response(null, { status: 503 }));
    await rates.forVisitor(); expect(fetcher.mock.calls.filter(([url]) => String(url).includes('monierate'))).toHaveLength(0);
  });
  test.each(['production', 'Staging', undefined])('without a key, %s never uses the official rate as a price', async name => {
    delete process.env.MONIERATE_API_KEY; if (name) process.env.RAILWAY_ENVIRONMENT_NAME = name; else delete process.env.RAILWAY_ENVIRONMENT_NAME;
    try { expect(await rates.forPayer()).toBeNull(); expect(await rates.forVisitor()).toBeNull(); expect(await saved()).toHaveLength(0); await expect(rates.checkNow(admin)).rejects.toThrow('not set up'); } finally { delete process.env.RAILWAY_ENVIRONMENT_NAME; }
  });
  test.each(['', undefined])('staging without a key (%p) prices test money from the official rate and makes no paid request', async key => {
    if (key === undefined) delete process.env.MONIERATE_API_KEY; else process.env.MONIERATE_API_KEY = key; process.env.RAILWAY_ENVIRONMENT_NAME = 'staging';
    try { expect((await rates.forPayer())!.buy).toBeCloseTo(BUY(1400), 6); expect((await rates.forVisitor())!.sell).toBeCloseTo(1379, 6); await copy().forVisitor(); expect(await saved()).toHaveLength(1);
      expect(fetcher).not.toHaveBeenCalled(); expect((await q("SELECT raw_main_response->>'standIn' AS s FROM billing_exchange_rates WHERE source='monierate'"))[0].s).toBe('staging');
      process.env.MONIERATE_API_KEY = KEY; await later(361); await rates.refresh(6 * HOUR); expect(fetcher).toHaveBeenCalledTimes(1);
    } finally { delete process.env.RAILWAY_ENVIRONMENT_NAME; }
  });
  test('a failed answer keeps the last good rate, saves nothing and never logs the key', async () => {
    await rates.refresh(0); await later(121);
    for (const bad of [async () => { throw new Error(KEY); }, async () => new Response('', { status: 500 }), async () => new Response('x'), async () => Response.json({ status: 'success', data: {} })]) { fetcher.mockImplementation(bad as any); await copy().refresh(2 * HOUR).catch(() => undefined); await later(121); }
    expect(fetcher).toHaveBeenCalledTimes(5); expect(await saved()).toHaveLength(1); expect((await rates.currentOrNull())!.buy).toBeCloseTo(BUY(1480), 6); expect(logs.join()).not.toContain(KEY);
  });
  test.each([['sudden_change', 1580], ['below_official_rate', 1399], ['too_far_above_official_rate', 1611]])('%s stops nothing: the last good rate stays in use and administrators hear about that check', async (reason, mid) => {
    await rate(reason === 'too_far_above_official_rate' ? 1600 : reason === 'below_official_rate' ? 1410 : 1480); const before = (await rates.payment())!.buy; fetcher.mockImplementation(async () => answer(mid)); expect(await rates.refresh(0)).toBe(false);
    expect((await saved()).at(-1)).toEqual({ mid, refused_reason: reason }); expect((await rates.current()).buy).toBe(before);
    expect((await rates.payment())!.buy).toBe(before); await Promise.all([rates.alertProblem(), copy().alertProblem()]); expect(await q("SELECT kind,user_id,detail FROM security_email_outbox")).toEqual([{ kind: 'rate_check_failed', user_id: null, detail: { reason, failedAt: expect.stringMatching(/^\d{4}-.*Z$/), stack: expect.stringContaining(`refused: ${reason}`) } }]);
    const checkout = await fund(10); expect(checkout.rate).toBeCloseTo(before, 6); expect(checkout.checkoutReady).toBe(true);
    const view = await wallet.getBalance(owner); expect(view).toMatchObject({ withdrawalsPaused: false, ngnEquivalent: { exchangeRate: expect.any(Number) } }); expect(view.buyRate).toBeCloseTo(before, 6); expect(view.usd).toBeDefined();
  });
  const aged = async (mid: number, hours: number) => { const at = Date.now() - hours * HOUR; await rate(mid, { ...providerRow(mid, at), fetchedAt: new Date(at) }); };
  test('payments go on at the last good rate for 5 days, then wait for a good one; paid money is still credited', async () => {
    fetcher.mockImplementation(async () => new Response(null, { status: 500 })); await expect(fund(10)).rejects.toMatchObject({ status: 503 }); expect(checkouts).not.toHaveBeenCalled(); expect((await wallet.getBalance(owner)).buyRate).toBeNull();
    await aged(1450, 119.9); const made = await fund(10); expect(made.amountNgn).toBeCloseTo(BUY(1450) * 10, 2); expect(await rates.alertProblem()).toBeNull();
    await q("UPDATE billing_exchange_rates SET provider_updated_at=provider_updated_at-interval '1 hour',raw_main_response=jsonb_set(raw_main_response,'{data,timestamp}',to_jsonb((raw_main_response#>>'{data,timestamp}')::bigint-3600000)) WHERE source='monierate'");
    await expect(fund(10)).rejects.toMatchObject({ status: 503 }); await expect(rates.current()).rejects.toMatchObject({ status: 503 }); expect(await wallet.getBalance(owner)).toMatchObject({ withdrawalsPaused: true, ngnEquivalent: null, buyRate: null, usd: expect.any(Object) });
    await Promise.all([rates.alertProblem(), copy().alertProblem()]); expect(await q("SELECT detail FROM security_email_outbox WHERE kind='rate_problem'")).toEqual([{ detail: { reason: 'last_rate_too_old' } }]); expect(await rates.adminStatus(admin)).toMatchObject({ paused: true, canSet: true, proposal: null, officialRate: 1400, buyRate: null, sellRate: null, last: { rate: 1450, manual: false, enteredBy: null } });
    // Paid after its checkout ended: credited at the last good rate although new payments wait.
    await q("UPDATE billing_transactions SET created_at=created_at-interval '2 hours',metadata=jsonb_set(metadata::jsonb,'{quoteExpiresAt}',to_jsonb((now()-interval '90 minutes')::text))::text WHERE reference=$1", [made.reference]); const late = await pay(made.reference); await wallet.completeSuccessfulFunding(late.id, late.proof as any); expect(await cents()).toBe(1000);
    // A refused answer does not end the pause. A good one does.
    await later(121); fetcher.mockImplementation(async () => answer(1600)); await rates.refresh(0); await expect(rates.current()).rejects.toMatchObject({ status: 503 }); expect(await rates.alertProblem()).toBe('last_rate_too_old');
    await later(361); fetcher.mockImplementation(async () => answer(1460)); expect(await rates.refresh(0)).toBe(true); expect((await rates.current()).buy).toBeCloseTo(BUY(1460), 6); expect(await rates.adminStatus(admin)).toMatchObject({ paused: false, canSet: false, problem: null });
  });
  describe('a rate entered by hand and approved by another administrator', () => {
    const no = { status: 403, response: { code: 'CONFIRMATION_REQUIRED' } }, KINDS = { rate_set: ['rate', 'replaces', 'largeChange'], rate_approve: ['proposalId', 'rate'] } as const;
    /** What Auth saves after it has checked the authenticator code. */
    const code = async (user: string, kind: 'rate_set' | 'rate_approve', requestId: string, from: any, minutes = 5) => q("INSERT INTO admin_action_confirmations(request_id,user_id,kind,digest,created_at,expires_at) VALUES($1,$2,$3,$4,now(),now()+$5*interval '1 minute')",
      [requestId, user, kind, moneyActionDigest(kind, Object.fromEntries(KINDS[kind].map(key => [key, from[key]]))), minutes]);
    const typed = async (rateText: string, largeChange = false) => ({ requestId: randomUUID(), rate: rateText, replaces: (await rates.adminStatus(admin)).last?.rateId ?? null, largeChange });
    const enter = async (rateText: string, largeChange = false, by = admin) => { const input = await typed(rateText, largeChange); await code(by, 'rate_set', input.requestId, input); await rates.propose(by, input); return input; };
    const approve = async (by: string, { requestId: proposalId, rate }: any, service = rates) => { const requestId = randomUUID(); await code(by, 'rate_approve', requestId, { proposalId, rate: Number(rate).toFixed(2) }); return service.approve(by, proposalId, requestId); };
    const states = async () => (await q('SELECT status FROM billing_rate_proposals ORDER BY entered_at')).map(r => r.status), paused = () => expect(rates.current()).rejects.toMatchObject({ status: 503 });
    test('does nothing until approved, then ends the pause, starts a new 5 days and records both people; the next good rate replaces it', async () => {
      await aged(1450, 130); const input = await enter('1470.50'); await paused(); expect(await rates.propose(admin, input)).toEqual({ id: input.requestId, status: 'waiting' });
      expect(await rates.adminStatus(second)).toMatchObject({ paused: true, canSet: false, proposal: { id: input.requestId, rate: 1470.5, lastRate: 1450, officialRate: 1400, enteredBy: 'admin@example.test', own: false, canApprove: true } }); expect((await rates.adminStatus(admin)).proposal).toMatchObject({ own: true, canApprove: false });
      expect(await q("SELECT user_id,detail FROM security_email_outbox WHERE kind='rate_approval_needed'")).toEqual([{ user_id: second, detail: { rate: 1470.5, previousRate: 1450 } }]);
      const requestId = randomUUID(); await code(second, 'rate_approve', requestId, { proposalId: input.requestId, rate: '1470.50' }); const saved = await rates.approve(second, input.requestId, requestId); expect(saved.buyRate).toBeCloseTo(BUY(1470.5), 6); expect(await rates.approve(second, input.requestId, requestId)).toEqual(saved);
      expect((await rates.current()).sell).toBeCloseTo(1470.5 * 0.985, 6); expect((await fund(10)).amountNgn).toBeCloseTo(BUY(1470.5) * 10, 1); expect(await rates.adminStatus(admin)).toMatchObject({ paused: false, problem: null, canSet: true, proposal: null, last: { rate: 1470.5, manual: true, enteredBy: 'admin@example.test', approvedBy: 'second@example.test' } });
      expect(await q("SELECT requested_by,accepted_by,raw_main_response->'previous'->>'rate' AS old,raw_main_response->>'rate' AS new FROM billing_exchange_rates WHERE source='manual'")).toEqual([{ requested_by: admin, accepted_by: second, old: '1450.000000', new: '1470.500000' }]);
      expect(await q('SELECT status,entered_by,decided_by,entered_at<=decided_at AS ordered FROM billing_rate_proposals')).toEqual([{ status: 'approved', entered_by: admin, decided_by: second, ordered: true }]); expect(await q("SELECT user_id,detail FROM security_email_outbox WHERE kind='rate_set_by_hand'")).toEqual([{ user_id: null, detail: { rate: 1470.5, previousRate: 1450 } }]);
      await rates.refresh(0); expect((await rates.current()).buy).toBeCloseTo(BUY(1480), 6); expect(await rates.adminStatus(admin)).toMatchObject({ canSet: false, last: { manual: false, approvedBy: null } });
    });
    test('the person who entered it can never approve it, also not with another account', async () => {
      await aged(1450, 130); const input = await enter('1470'); await expect(approve(admin, input)).rejects.toMatchObject({ status: 403 }); await q("INSERT INTO auth_financial_identities(user_id,person_id,active,recovery_cleared_at) VALUES($1,'ada',true,now()),($2,'ada',true,now())", [admin, second]);
      await expect(approve(second, input)).rejects.toMatchObject({ status: 403, message: 'Another Platform Admin must approve this rate' }); expect((await rates.adminStatus(second)).proposal).toMatchObject({ own: false, canApprove: false }); await paused();
      // With nobody else to approve, it cannot be entered at all.
      await rates.cancelProposal(admin, input.requestId); await expect(enter('1470')).rejects.toMatchObject({ status: 409 }); await q("UPDATE auth_financial_identities SET person_id='ben' WHERE user_id=$1", [second]); await approve(second, await enter('1471')); expect((await rates.current()).buy).toBeCloseTo(BUY(1471), 6);
    });
    test('both steps need a code for exactly this rate, from this administrator, still in time', async () => {
      await aged(1450, 130); const one = await typed('1470'); await expect(rates.propose(admin, one)).rejects.toMatchObject(no); await code(second, 'rate_set', one.requestId, one); await expect(rates.propose(admin, one)).rejects.toMatchObject(no);
      const old = await typed('1470'); await code(admin, 'rate_set', old.requestId, old, -1 as any).catch(() => undefined); await expect(rates.propose(admin, old)).rejects.toMatchObject(no); const other = await typed('1470'); await code(admin, 'rate_set', other.requestId, other); await expect(rates.propose(admin, { ...other, rate: '1475' })).rejects.toMatchObject(no);
      const input = await enter('1470'), id = randomUUID(); await expect(rates.approve(second, input.requestId, id)).rejects.toMatchObject(no); await code(second, 'rate_approve', id, { proposalId: input.requestId, rate: '1475.00' }); await expect(rates.approve(second, input.requestId, id)).rejects.toMatchObject(no); await paused(); expect(await states()).toEqual(['waiting']);
    });
    test('a good automatic rate cancels the waiting one; a refused answer does not', async () => {
      await aged(1450, 130); const input = await enter('1470'); fetcher.mockImplementation(async () => answer(1600)); await rates.refresh(0); expect(await states()).toEqual(['waiting']); await later(361); fetcher.mockImplementation(async () => answer(1460)); await rates.refresh(0);
      expect(await states()).toEqual(['overtaken']); await expect(approve(second, input)).rejects.toMatchObject({ status: 409 }); expect((await rates.current()).buy).toBeCloseTo(BUY(1460), 6);
      await q('TRUNCATE billing_exchange_rates,billing_rate_proposals CASCADE'); await official(); await aged(1450, 130); const next = await enter('1470'); await later(361); fetcher.mockImplementation(async () => answer(1580)); await rates.refresh(0); await rates.accept(second, (await rates.adminStatus(second)).waiting!.rateId); expect(await states()).toEqual(['overtaken']); await expect(approve(second, next)).rejects.toMatchObject({ status: 409 });
    });
    test('a rate that nobody approves ends after 24 hours, and a new one can be entered', async () => {
      await aged(1450, 130); const input = await enter('1470'); await expect(enter('1475', false, second)).rejects.toMatchObject({ status: 409 }); await q("UPDATE billing_rate_proposals SET entered_at=entered_at-interval '24 hours',expires_at=expires_at-interval '24 hours'");
      await expect(approve(second, input)).rejects.toMatchObject({ status: 409 }); expect(await rates.adminStatus(admin)).toMatchObject({ proposal: null, canSet: true }); await paused(); await approve(admin, await enter('1475', false, second)); expect(await states()).toEqual(['expired', 'approved']); expect((await rates.current()).buy).toBeCloseTo(BUY(1475), 6);
    });
    test('two approvals, or an approval and a cancel, at the same moment give one result', async () => {
      await aged(1450, 130); await q("INSERT INTO platform_user_role_grants(user_id,role_key,scope) VALUES($1,'super_admin','billing')", [owner]); const input = await enter('1470'); const both = await Promise.allSettled([approve(second, input), approve(owner, input, copy())]); expect(both.filter(x => x.status === 'fulfilled')).toHaveLength(1); expect(both.find(x => x.status === 'rejected')).toMatchObject({ reason: { status: 409 } });
      expect(await q("SELECT 1 FROM billing_exchange_rates WHERE source='manual'")).toHaveLength(1); const next = await enter('1472'); await Promise.allSettled([approve(second, next), copy().cancelProposal(admin, next.requestId)]); const made = (await q("SELECT 1 FROM billing_exchange_rates WHERE source='manual'")).length; expect([made, (await states()).at(-1)]).toEqual(made === 2 ? [2, 'approved'] : [1, 'cancelled']);
    });
    test('a cancelled rate cannot be approved, nor one from a person who lost access', async () => {
      await aged(1450, 130); const input = await enter('1470'); await rates.cancelProposal(second, input.requestId); await expect(approve(second, input)).rejects.toMatchObject({ status: 409 }); const next = await enter('1471'); await q("UPDATE platform_user_role_grants SET state='revoked' WHERE user_id=$1", [admin]); await expect(approve(second, next)).rejects.toMatchObject({ status: 409 }); await paused();
    });
    test('a large change needs a clear confirmation, a wrong digit is always refused, and a mistake can be corrected', async () => {
      await aged(1450, 130); await expect(enter('1600')).rejects.toMatchObject({ status: 409, response: { code: 'LARGE_CHANGE' } }); for (const wrong of ['14705', '2175.01', '966', '147']) await expect(enter(wrong, true)).rejects.toMatchObject({ status: 400 });
      for (const bad of ['0', '-5', '1e3', '1470.123', '']) await expect(rates.propose(admin, await typed(bad))).rejects.toMatchObject({ status: 400 }); const big = await enter('1600', true); expect((await rates.adminStatus(second)).proposal).toMatchObject({ largeChange: true }); await approve(second, big); await approve(admin, await enter('1605', false, second).catch(() => enter('1605', true, second))); expect((await rates.current()).buy).toBeCloseTo(BUY(1605), 6);
    });
    test('never replaces a healthy rate, works before the first one, and is for Platform Admins of Billing only', async () => {
      await aged(1450, 23); await expect(enter('1470')).rejects.toMatchObject({ status: 409 }); await q("DELETE FROM billing_exchange_rates WHERE source='monierate'"); await approve(second, await enter('1470', true)); expect((await rates.current()).buy).toBeCloseTo(BUY(1470), 6);
      await q('TRUNCATE billing_exchange_rates,billing_rate_proposals CASCADE'); fetcher.mockImplementation(async () => new Response(null, { status: 503 })); await expect(enter('1470', true)).rejects.toMatchObject({ status: 400 }); await aged(1450, 130);
      // Withdrawal approvals are not needed for this, only for Check rate now and sudden changes.
      const as = (roles: string[]) => new AdminExchangeRateController({ rolesFor: async () => roles, approver: async () => { throw new ForbiddenException(); } } as any, rates), input = await typed('1470', true); await code(admin, 'rate_set', input.requestId, input); const req = { user: { sub: admin } };
      for (const call of [() => as(['billing_admin']).set(req, input), () => as(['super_admin']).set({}, input), () => as(['billing_admin']).approve(req, input.requestId, { requestId: randomUUID() }), () => as(['billing_admin']).cancel(req, input.requestId)]) await expect(call()).rejects.toMatchObject({ status: 403 }); expect(await as(['super_admin']).set(req, input)).toMatchObject({ status: 'success' }); await approve(second, input);
    });
  });
  test('every failed check on live is reported with its time and stack trace, never the key', async () => {
    const failures = () => q("SELECT detail FROM security_email_outbox WHERE kind='rate_check_failed' ORDER BY created_at"); await rate(1480);
    for (let i = 1; i <= 2; i++) { fetcher.mockImplementation(async () => { throw new Error(`no route ${KEY}`, { cause: new Error(`socket ${KEY}`) }); }); await later(121); await expect(rates.refresh(0)).rejects.toThrow(); expect(await failures()).toHaveLength(i); }
    const [{ detail }] = await failures(); expect(detail).toMatchObject({ reason: 'check_failed', failedAt: expect.stringMatching(/Z$/) }); expect(detail.stack).toMatch(/no route \[hidden\][\s\S]*\n\s+at [\s\S]*Cause: Error: socket \[hidden\]/); expect(JSON.stringify(detail)).not.toContain(KEY);
    const mail = (EmailService.prototype as any).buildSecurityNotice('rate_check_failed', { ...detail, stack: `<b>${detail.stack}` }, new Date()); expect(mail.subject).toContain('A CrimFig rate check failed'); expect(mail.textContent).toMatch(/Failed at: \d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3} UTC[\s\S]*Stack trace:\n/); expect(mail.htmlContent).toContain('&lt;b&gt;Error: no route [hidden]');
    expect((AdminSecurityService.prototype as any).plain({ ...detail, secret: 'x', reference: 'r1', held: 1 })).toEqual({ ...detail, reference: 'r1', held: 1 });
    await expect(rates.checkNow(admin)).rejects.toMatchObject({ status: 429 }); expect(await failures()).toHaveLength(2); await later(2); await expect(rates.checkNow(admin)).rejects.toMatchObject({ status: 503 }); expect(await failures()).toHaveLength(3);
    await q("DELETE FROM billing_exchange_rates WHERE source='exchangerate_api'"); await later(361); await expect(rates.refresh(0)).rejects.toThrow(); await expect(copy().refresh(0)).rejects.toThrow(); expect((await failures()).filter(f => f.detail.reason === 'official_rate_missing')).toHaveLength(1);
    await rates.alertProblem(); expect(await q("SELECT 1 FROM security_email_outbox WHERE kind='rate_problem'")).toHaveLength(0);
  });
  test('staging sends no rate notices at all', async () => {
    process.env.RAILWAY_ENVIRONMENT_NAME = 'staging';
    try { await rates.alertProblem(); fetcher.mockImplementation(async () => { throw new Error('down'); }); await expect(rates.refresh(0)).rejects.toThrow(); fetcher.mockImplementation(async () => answer(1000)); await later(361); await rates.refresh(0); await rates.alertProblem();
      expect((await saved()).at(-1)!.refused_reason).toBe('below_official_rate'); await q('DELETE FROM billing_exchange_rates'); fetcher.mockImplementation(async () => new Response(null, { status: 503 })); await later(361); await expect(rates.refresh(0)).rejects.toThrow(); expect(await q('SELECT 1 FROM security_email_outbox')).toHaveLength(0);
    } finally { delete process.env.RAILWAY_ENVIRONMENT_NAME; }
  });
  test('an administrator can accept a sudden change once, and nothing else', async () => {
    await rate(1480); fetcher.mockImplementation(async () => answer(1580)); await rates.refresh(0); const { waiting } = await rates.adminStatus(admin); expect(waiting).toMatchObject({ buyRate: 1603.7, sellRate: 1556.3 });
    const both = await Promise.allSettled([rates.accept(admin, waiting!.rateId), copy().accept(admin, waiting!.rateId)]); expect(both.filter(b => b.status === 'fulfilled')).toHaveLength(1); expect((await rates.current()).sell).toBe(1556.3);
    await rate(1300, { refusedReason: 'below_official_rate' }); const [row] = await q("SELECT id FROM billing_exchange_rates WHERE refused_reason='below_official_rate'"); await expect(rates.accept(admin, row.id)).rejects.toMatchObject({ status: 409 });
  });
  test('while a sudden change waits, withdrawals use the lower rate and payments the last good one', async () => {
    await rate(1480); fetcher.mockImplementation(async () => answer(1580)); await rates.refresh(0); expect((await rates.current()).sell).toBeCloseTo(1480 * 0.985, 6);
    fetcher.mockImplementation(async () => answer(1401)); await rates.refresh(0); expect((await rates.current()).sell).toBeCloseTo(1401 * 0.985, 6); expect((await rates.payment())!.buy).toBeCloseTo(BUY(1480), 6);
  });
  test('a check by hand makes one request, shows old and new rates, and records who asked', async () => {
    await rate(1480); fetcher.mockImplementation(async () => answer(1500)); const both = await Promise.allSettled([rates.checkNow(admin), copy().checkNow(admin)]); expect(fetcher).toHaveBeenCalledTimes(1);
    const done = both.find(b => b.status === 'fulfilled') as PromiseFulfilledResult<any>, not = both.find(b => b.status === 'rejected') as PromiseRejectedResult; expect(not.reason.status).toBe(429);
    expect(done.value).toMatchObject({ before: { sellRate: 1457.8 }, status: { problem: null, sellRate: 1477.5, waiting: null } }); expect(await q('SELECT requested_by FROM billing_exchange_rates WHERE usd_to_ngn=1500')).toEqual([{ requested_by: admin }]);
    await later(1.1); fetcher.mockImplementation(async () => answer(1590)); const { status } = await rates.checkNow(admin); expect(status).toMatchObject({ problem: 'sudden_change', sellRate: 1477.5, waiting: { sellRate: 1566.15 } });
    await rates.accept(admin, status.waiting!.rateId); expect(fetcher).toHaveBeenCalledTimes(2); expect((await rates.current()).sell).toBe(1566.15); expect(await q('SELECT accepted_by FROM billing_exchange_rates WHERE accepted_by IS NOT NULL')).toEqual([{ accepted_by: admin }]);
    await later(1.1); fetcher.mockImplementation(async () => new Response('', { status: 500 })); await expect(rates.checkNow(admin)).rejects.toMatchObject({ status: 503 }); expect((await rates.current()).sell).toBe(1566.15);
    const no = new AdminExchangeRateController({ approver: async () => { throw new ForbiddenException(); } } as any, rates); await later(5); await expect(no.check({} as any)).rejects.toMatchObject({ status: 403 }); expect(fetcher).toHaveBeenCalledTimes(3);
  });
  test('limits hold when deposits arrive together, counting unpaid checkouts', async () => {
    await rate(1480); await expect(fund(1000.01)).rejects.toMatchObject({ response: { code: 'FUNDING_LIMIT' } });
    const all = await Promise.allSettled(Array.from({ length: 5 }, () => fund(700))); expect(all.filter(a => a.status === 'fulfilled')).toHaveLength(2); expect(checkouts).toHaveBeenCalledTimes(2);
    await expect(fund(600.01)).rejects.toThrow('$600.00 more'); await fund(600); await q("UPDATE billing_transactions SET created_at=now()-interval '25 hours',updated_at=now()-interval '25 hours'"); await fund(1000);
  });
  test('a checkout ends after 30 minutes, and paying in time keeps its quote', async () => {
    await rate(1480); const c = await fund(100), id = c.requestId; expect(Date.parse(c.quoteExpiresAt) - Date.now()).toBeGreaterThan(29 * 60_000); expect(c.expired).toBe(false);
    const old = new Date(Date.now() - 60_000).toISOString(); await q("UPDATE billing_transactions SET metadata=jsonb_set(metadata::jsonb,'{quoteExpiresAt}',to_jsonb($1::text))::text", [old]);
    expect(await wallet.recoverFundingRequest(owner, id)).toMatchObject({ expired: true, checkoutReady: false }); await rate(1540);
    const p = await pay(c.reference!, 120_000); await wallet.completeSuccessfulFunding(p.id, p.proof); expect(await cents()).toBe(10_000);
  });
  test.each([[1540, Math.floor(10_000 * 1480 / 1540)], [1450, 10_000]])('a late payment at a middle rate of %s is credited once and never gains', async (mid, expected) => {
    await rate(1480); const c = await fund(100); await q("UPDATE billing_transactions SET metadata=jsonb_set(metadata::jsonb,'{quoteExpiresAt}',to_jsonb($1::text))::text", [new Date(Date.now() - 60_000).toISOString()]); await rate(mid);
    const p = await pay(c.reference!); await Promise.all(Array.from({ length: 4 }, () => wallet.completeSuccessfulFunding(p.id, p.proof))); expect(await cents()).toBe(expected); expect((await wallet.recoverFundingRequest(owner, c.requestId)).status).toBe('completed');
    const [t] = await q('SELECT amount_usd_cents,exchange_rate_numeric::float8 AS r FROM billing_transactions'); expect(t).toEqual({ amount_usd_cents: expected, r: mid === 1540 ? 1563.1 : 1502.2 });
  });
});
