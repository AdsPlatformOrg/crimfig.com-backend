jest.mock('../../src/config/config', () => ({ config: { JWT: {}, EMAIL: {}, APP: { AUTH_WEB_URL: 'https://auth.example.test' }, FINANCIAL_AUTH: {}, ENCRYPTION: {}, SUPPORT: { OUTBOX_WORKER_ENABLED: false } } }));
import { spawnSync } from 'child_process';
import { randomUUID } from 'crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '@crimfig/database/schema';
import { requireServiceSchema } from '../../../database/schema/service-readiness';
import { AdsOperationsService } from '../../../api/ads-api/src/modules/ads-operations/ads-operations.service';
import { CampaignsService } from '../../../api/ads-api/src/modules/campaigns/campaigns.service';
import { PromotersService } from '../../../api/ads-api/src/modules/promoters/promoters.service';
import { TransactionsService } from '../../../api/billing-api/src/modules/transactions/transactions.service';
import { WithdrawalsService } from '../../../api/billing-api/src/modules/withdrawals/withdrawals.service';
import { AuthService } from '../../src/modules/auth/auth.service';
import { SupportService } from '../../src/modules/support/support.service';

const run = process.env.PLAN0226_PG_URL ? describe : describe.skip;
const root = resolve(__dirname, '../../..');
const migration = '0087_internal_serial_numbers';
const tables = ['users', 'ads_campaigns', 'ads_promoter_websites', 'billing_transactions', 'billing_withdrawal_requests', 'support_tickets', 'audit_logs'];

/** Real migrations on a temporary local database: made-up rows first, then the PLAN-0226 migration. */
run('PLAN-0226 serial numbers on PostgreSQL', () => {
  let base: URL, home: Pool, pool: Pool, db: any, earlier: string, before: Record<string, any[]>;
  const full = process.env.RELEASE_MIGRATIONS_DIR || join(root, 'database/migrations');
  const rows = async (text: string, values: unknown[] = []) => (await pool.query(text, values)).rows;
  const migrate = (folder: string, ...args: string[]) => spawnSync(process.execPath, ['scripts/release-migrate.cjs', ...args], { cwd: root, encoding: 'utf8', windowsHide: true,
    env: { ...process.env, DATABASE_URL: base.href, DB_SSL: 'false', RAILWAY_ENVIRONMENT_NAME: 'staging', RELEASE_MIGRATIONS_DIR: folder } });
  const withoutNumber = (table: string) => rows(`SELECT id, to_jsonb(t) - 'serial_no' AS data FROM ${table} t ORDER BY id`);
  const person = async (target: any = db, createdAt?: Date) => (await target.insert(schema.users).values({ email: `${randomUUID()}@example.test`, status: 'ACTIVE', isEmailVerified: true, ...(createdAt && { createdAt }) }).returning())[0];

  /** One row in each of the seven tables, added through Drizzle exactly as the services do. */
  const add = async (createdAt?: Date, target: any = db) => {
    const at = createdAt ? { createdAt, updatedAt: createdAt } : {};
    const user = await person(target, createdAt);
    const [rate] = await db.insert(schema.billingExchangeRates).values({ usdToNgn: '1000', source: 'frankfurter' } as any).returning();
    const [bank] = await db.insert(schema.billingBankAccounts).values({ userId: user.id, bankName: 'Test Bank', bankCode: '001', accountNumber: '0001234567', accountName: 'Pat Owner' }).returning();
    const [promoter] = await db.insert(schema.adsPromoters).values({ userId: user.id, type: 'WEBSITE' }).returning();
    const domain = `${randomUUID()}.example.test`;
    const [campaign] = await target.insert(schema.adsCampaigns).values({ advertiserId: user.id, title: 'Fixture', budgetUsdCents: 1000, remainingBudgetUsdCents: 1000, ...at }).returning();
    const [website] = await target.insert(schema.adsPromoterWebsites).values({ promoterId: promoter.id, domain, url: `https://${domain}`, verificationToken: randomUUID(), verificationMethod: 'dns_txt', ...at }).returning();
    const [transaction] = await target.insert(schema.billingTransactions).values({ userId: user.id, type: 'wallet_fund', status: 'completed', amountUsdCents: 500, reference: randomUUID(), ...at }).returning();
    const [withdrawal] = await target.insert(schema.billingWithdrawalRequests).values({ userId: user.id, amountUsdCents: 500, amountNgnKobo: 500000, exchangeRateId: rate.id, bankAccountId: bank.id, transactionId: transaction.id, ...at }).returning();
    const [ticket] = await target.insert(schema.supportTickets).values({ ticketNumber: randomUUID().slice(0, 30), userId: user.id, category: 'technical', subject: 'Fixture', ...at }).returning();
    const [log] = await target.insert(schema.auditLogs).values({ userId: user.id, action: 'FIXTURE', metadata: { note: 'kept' }, ...(createdAt && { createdAt }) }).returning();
    return { user, promoter, campaign, website, transaction, withdrawal, ticket, log, bank, rate };
  };
  const numbers = (table: string) => rows(`SELECT id, serial_no::int AS n FROM ${table} ORDER BY serial_no`);

  beforeAll(async () => {
    base = new URL(process.env.PLAN0226_PG_URL!);
    if (base.hostname !== '127.0.0.1' || base.port !== '25472' || base.pathname !== '/plan0009_test' || base.username !== 'plan0009test') throw Error('Refusing non-disposable database');
    home = new Pool({ connectionString: base.href, max: 1 });
    await home.query('CREATE DATABASE plan0226_upgrade');
    base.pathname = '/plan0226_upgrade';
    // Every migration except this one, as the live database is just before the release.
    earlier = mkdtempSync(join(tmpdir(), 'crimfig-plan0226-'));
    cpSync(full, earlier, { recursive: true });
    const file = join(earlier, 'meta/_journal.json'), journal = JSON.parse(readFileSync(file, 'utf8'));
    expect(journal.entries.pop().tag).toBe(migration);
    writeFileSync(file, JSON.stringify(journal));
    rmSync(join(earlier, migration + '.sql'));
    const first = migrate(earlier, '--initialize-staging');
    if (first.status) throw Error(first.stderr);
    pool = new Pool({ connectionString: base.href, max: 10 });
    db = drizzle(pool, { schema });
    // Saved newest first, with two rows at the same moment, so the saved order is not the right order.
    for (const day of [9, 3, 3, 7, 1]) await add(new Date(Date.UTC(2026, 10, day)));
    before = Object.fromEntries(await Promise.all(tables.map(async table => [table, await withoutNumber(table)])));
  }, 180_000);
  afterAll(async () => {
    await pool?.end();
    await home?.query('DROP DATABASE IF EXISTS plan0226_upgrade WITH (FORCE)');
    await home?.end();
    if (earlier) rmSync(earlier, { recursive: true, force: true });
  });

  test('a busy table makes the migration give up quickly and change nothing', async () => {
    const busy = await pool.connect();
    try {
      await busy.query('BEGIN');
      await busy.query('UPDATE users SET preferred_locale = preferred_locale');
      const started = Date.now(), result = migrate(full);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('55P03');
      expect(Date.now() - started).toBeLessThan(15_000);
    } finally { await busy.query('ROLLBACK'); busy.release(); }
    expect(await rows("SELECT 1 FROM information_schema.columns WHERE column_name = 'serial_no'")).toEqual([]);
  }, 30_000);

  test('existing rows are numbered oldest first and nothing else in them changes', async () => {
    const result = migrate(full);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    for (const table of tables) {
      expect(await withoutNumber(table)).toEqual(before[table]);
      const expected = await rows(`SELECT id, row_number() OVER (ORDER BY created_at, id)::int AS n FROM ${table} ORDER BY n`);
      expect(expected).toHaveLength(5);
      expect(await numbers(table)).toEqual(expected);
    }
    // Numbering must not look like a password or email change, which would hold withdrawals for 48 hours.
    expect(await rows('SELECT 1 FROM auth_security_changes')).toEqual([]);
    expect(migrate(full).status).toBe(0);
  }, 60_000);

  test('the UUID is still the primary key and the number is unique, filled in and indexed', async () => {
    for (const table of tables) {
      const keys = await rows("SELECT contype, pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid = $1::regclass AND contype = 'p'", [table]);
      expect(keys).toEqual([{ contype: 'p', definition: 'PRIMARY KEY (id)' }]);
      expect(await rows("SELECT data_type, is_nullable, identity_generation FROM information_schema.columns WHERE table_name = $1 AND column_name = 'serial_no'", [table]))
        .toEqual([{ data_type: 'bigint', is_nullable: 'NO', identity_generation: 'ALWAYS' }]);
      expect(await rows("SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conname = $1", [table + '_serial_no_key'])).toEqual([{ definition: 'UNIQUE (serial_no)' }]);
    }
    expect(await rows("SELECT 1 FROM pg_constraint WHERE contype = 'f' AND pg_get_constraintdef(oid) LIKE '%serial_no%'")).toEqual([]);
    expect(await rows("SELECT 1 FROM pg_indexes WHERE tablename = 'users' AND indexname = 'users_created_at_idx'")).toHaveLength(1);
    expect(await rows("SELECT 1 FROM pg_indexes WHERE tablename = 'audit_logs' AND indexname = 'audit_logs_created_at_idx'")).toHaveLength(1);
    for (const service of ['ads', 'billing', 'auth'] as const) await expect(requireServiceSchema(db, service)).resolves.toBeUndefined();
  });

  test('the same service code adds rows before and after, and new rows continue the count', async () => {
    const added = await add();
    for (const row of [added.user, added.campaign, added.website, added.transaction, added.withdrawal, added.ticket, added.log]) expect(Object.keys(row)).not.toContain('serialNo');
    const ids: Record<string, string> = { users: added.user.id, ads_campaigns: added.campaign.id, ads_promoter_websites: added.website.id,
      billing_transactions: added.transaction.id, billing_withdrawal_requests: added.withdrawal.id, support_tickets: added.ticket.id, audit_logs: added.log.id };
    for (const table of tables) expect((await numbers(table)).at(-1)).toEqual({ id: ids[table], n: 6 });
    await expect(pool.query("INSERT INTO users(email, serial_no) VALUES('chosen@example.test', 1)")).rejects.toMatchObject({ code: '428C9' });
  });

  test('rows added at the same time get different numbers, and a cancelled one only leaves a gap', async () => {
    const one = await pool.connect(), two = await pool.connect(), three = await pool.connect();
    try {
      for (const client of [one, two, three]) await client.query('BEGIN');
      const open = await Promise.all([one, two, three].map(client => client.query('INSERT INTO users(email) VALUES($1) RETURNING serial_no::int AS n', [`${randomUUID()}@example.test`])));
      expect(new Set(open.map(result => result.rows[0].n)).size).toBe(3);
      await one.query('COMMIT'); await two.query('ROLLBACK'); await three.query('COMMIT');
    } finally { for (const client of [one, two, three]) client.release(); }
    await Promise.all(Array.from({ length: 20 }, () => add()));
    for (const table of tables) {
      const list = (await numbers(table)).map(row => row.n);
      expect(new Set(list).size).toBe(list.length);
    }
  }, 30_000);

  test('a role that may only add and read rows needs no extra permission', async () => {
    const { user, promoter, rate, bank } = await add(), client = await pool.connect();
    try {
      await client.query(`CREATE ROLE p226_writer NOLOGIN; GRANT USAGE ON SCHEMA public TO p226_writer; GRANT SELECT, INSERT ON ${tables.join(', ')} TO p226_writer; SET ROLE p226_writer`);
      await expect(client.query("SELECT nextval(pg_get_serial_sequence('users', 'serial_no'))")).rejects.toMatchObject({ code: '42501' });
      await expect(client.query('UPDATE billing_transactions SET amount_usd_cents = 1')).rejects.toMatchObject({ code: '42501' });
      const writer = drizzle(client, { schema });
      await person(writer);
      await writer.insert(schema.adsCampaigns).values({ advertiserId: user.id, title: 'Role', budgetUsdCents: 1, remainingBudgetUsdCents: 1 });
      await writer.insert(schema.adsPromoterWebsites).values({ promoterId: promoter.id, domain: 'role.example.test', url: 'https://role.example.test', verificationToken: 'x', verificationMethod: 'dns_txt' });
      await writer.insert(schema.supportTickets).values({ ticketNumber: 'role', userId: user.id, category: 'technical', subject: 'Role' });
      await writer.insert(schema.billingWithdrawalRequests).values({ userId: user.id, amountUsdCents: 500, amountNgnKobo: 1, exchangeRateId: rate.id, bankAccountId: bank.id });
      await writer.insert(schema.auditLogs).values({ userId: user.id, action: 'ROLE' });
      // PLAN-0200 gives transactions their own order from a sequence of its own, which its release must allow.
      await client.query("RESET ROLE; DO $$ BEGIN IF to_regclass('billing_ledger_order') IS NOT NULL THEN GRANT USAGE ON SEQUENCE billing_ledger_order TO p226_writer; END IF; END $$; SET ROLE p226_writer");
      await writer.insert(schema.billingTransactions).values({ userId: user.id, type: 'wallet_fund', status: 'completed', amountUsdCents: 1 });
    } finally {
      await client.query('RESET ROLE; DROP OWNED BY p226_writer; DROP ROLE p226_writer');
      client.release();
    }
  });

  test('the protections on these tables still work', async () => {
    const { user, campaign } = await add();
    // The access history is append-only, so it was left without a number.
    expect(await rows("SELECT 1 FROM information_schema.columns WHERE table_name = 'platform_role_audit' AND column_name = 'serial_no'")).toEqual([]);
    await expect(pool.query("UPDATE platform_role_audit SET reason = 'changed'")).rejects.toMatchObject({ code: '55000' });
    await pool.query("UPDATE users SET password_hash = 'changed' WHERE id = $1", [user.id]);
    expect(await rows('SELECT user_id FROM auth_security_changes')).toEqual([{ user_id: user.id }]);
    const name = () => rows('SELECT report_pseudonym FROM ads_campaigns WHERE id = $1', [campaign.id]);
    const [saved] = await name();
    expect(saved.report_pseudonym).toMatch(/^ad-/);
    await pool.query("UPDATE ads_campaigns SET report_pseudonym = 'chosen' WHERE id = $1", [campaign.id]);
    expect(await name()).toEqual([saved]);
    await expect(pool.query('UPDATE billing_transactions SET serial_no = 1')).rejects.toMatchObject({ code: '428C9' });
  });

  test('no service reply contains the number', async () => {
    const { user, promoter, campaign, website, transaction } = await add();
    const mail: any = { buildSupportEmailContent: () => ({}), sendSupportEmail: async () => ({ accepted: true }) };
    const support = new SupportService(db, { rolesFor: async () => ['support_agent'] } as any, mail);
    const campaigns = new CampaignsService(db, { getCampaignEscrow: async () => null } as any, { getTargets: async () => [], listTargets: async () => [] } as any);
    const operations = new AdsOperationsService(db), ticket = await support.create(user.id, { requestId: randomUUID(), category: 'technical', subject: 'Need help', body: 'Please help with this issue.' } as any);
    const replies: Record<string, any> = {
      profile: await new AuthService(db, {} as any, {} as any, {} as any).getProfile(user.id),
      transactions: await new TransactionsService(db).getUserTransactions(user.id),
      transaction: await new TransactionsService(db).getTransactionById(user.id, transaction.id),
      withdrawals: await new WithdrawalsService(db, {} as any, {} as any, {} as any).getUserWithdrawals(user.id),
      websites: await new PromotersService(db).getWebsites(promoter.id),
      campaigns: await campaigns.getAdvertiserCampaigns(user.id),
      ticket, tickets: await support.list(user.id, {} as any), ticketDetail: await support.detail(user.id, ticket.id),
      staffTickets: await support.list(user.id, {} as any, true), staffTicketDetail: await support.detail(user.id, ticket.id, true),
      review: await operations.reviewWebsitePolicy(website.id, 'rejected', 'Not enough content', user.id),
    };
    for (const table of [schema.users, schema.adsCampaigns, schema.adsPromoterWebsites, schema.billingTransactions, schema.billingWithdrawalRequests, schema.supportTickets, schema.auditLogs]) {
      replies[`whole row ${Object.keys(replies).length}`] = await db.select().from(table).limit(1);
    }
    expect(JSON.stringify(replies.campaigns)).toContain(campaign.id);
    expect(JSON.stringify(replies.websites)).toContain(website.id);
    for (const [name, reply] of Object.entries(replies)) {
      const text = JSON.stringify(reply, (_key, value) => typeof value === 'bigint' ? String(value) : value) ?? '';
      expect(`${name}: ${/serial_?no/i.test(text)}`).toBe(`${name}: false`);
    }
  });
});
