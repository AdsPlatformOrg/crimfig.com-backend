import { VersioningType } from '@nestjs/common';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from '@crimfig/database/schema';
import { DATABASE_TOKEN } from '../../../api/billing-api/src/modules/database/database.module';
import { BillingAccessGuard } from '../../../api/billing-api/src/modules/security/billing-access.guard';
import { TransactionsController } from '../../../api/billing-api/src/modules/transactions/transactions.controller';
import { TransactionsService } from '../../../api/billing-api/src/modules/transactions/transactions.service';

const YEAR = '?from=2026-02-01&to=2027-01-31';
const run = process.env.PLAN0232_PG_URL ? describe : describe.skip;

/** Real migrations, sign-in guard, routes and queries. */
run('PLAN-0232 transaction history on PostgreSQL', () => {
  let pool: Pool, app: any, origin: string, owner: string, other: string;
  const jwt = new JwtService({ secret: 'plan0232-local-only-signing-key' });

  beforeAll(async () => {
    const url = new URL(process.env.PLAN0232_PG_URL!);
    if (url.hostname !== '127.0.0.1' || url.port !== '25458' || url.pathname !== '/plan0232_test' || url.username !== 'plan0232test') throw Error('Refusing non-disposable database');
    process.env.JWT_ACCESS_SECRET = 'plan0232-local-only-signing-key';
    pool = new Pool({ connectionString: url.href, max: 4 });
    const module = await Test.createTestingModule({ controllers: [TransactionsController], providers: [TransactionsService, Reflector,
      { provide: JwtService, useValue: jwt }, { provide: DATABASE_TOKEN, useValue: drizzle(pool, { schema }) }, { provide: APP_GUARD, useClass: BillingAccessGuard }] }).compile();
    app = module.createNestApplication({ logger: false });
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' }); app.setGlobalPrefix('api');
    await app.listen(0, '127.0.0.1'); origin = (await app.getUrl()).replace('[::1]', '127.0.0.1');
    owner = await user(); other = await user();
    for (let i = 0; i < 45; i++) await row(owner, { at: '2026-11-15T10:00:00Z' }); // All at one time, to test the page order.
    await row(owner, { type: 'wallet_withdraw', status: 'pending', at: '2026-11-30T22:59:59Z' });
    await row(owner, { at: '2026-11-30T23:00:00Z', reference: 'first-of-december' });
    await row(owner, { type: 'internal_debit', at: '2026-12-10T10:00:00Z', metadata: { kind: 'campaign_escrow', description: 'Campaign budget reserved' } });
    await row(owner, { at: '2026-12-31T22:59:59Z', reference: 'last-of-december' });
    await row(owner, { at: '2026-12-31T23:00:00Z', reference: 'first-of-january' });
    await row(other, { at: '2026-12-15T10:00:00Z', reference: 'someone-else' });
  }, 30000);
  afterAll(async () => { await app?.close(); await pool?.end(); });

  async function user() {
    const id = randomUUID(); await pool.query("insert into users(id,email,status) values($1,$2,'ACTIVE')", [id, `${id}@example.test`]); return id;
  }
  async function row(userId: string, { type = 'wallet_fund', status = 'completed', at, reference = null, metadata = {} }: any) {
    await pool.query(`insert into billing_transactions(user_id,type,status,provider,amount_usd_cents,amount_ngn_kobo,exchange_rate_numeric,reference,metadata,created_at)
      values($1,$2,$3,'internal',1000,1550000,1550,$4,$5,$6)`, [userId, type, status, reference, JSON.stringify(metadata), at]);
  }
  const get = (path: string, userId: string | null = owner) => fetch(`${origin}/api/v1/transactions${path}`, {
    headers: userId ? { authorization: `Bearer ${jwt.sign({ sub: userId, email: 'owner@example.test', type: 'access' }, { expiresIn: '5m' })}` } : {} });
  const list = async (path: string, userId?: string) => ((await (await get(path, userId)).json()) as any).data as any;

  test('needs a sign-in, and shows only the signed-in person’s rows', async () => {
    for (const path of ['', '/export']) expect((await get(path, null)).status).toBe(401);
    expect((await list('', other)).items.map((item: any) => item.reference)).toEqual(['someone-else']);
    expect(await (await get('/export' + YEAR)).text()).not.toContain('someone-else');
    expect(JSON.stringify(await list('?limit=100'))).not.toContain('someone-else');
  });

  test('every row can be reached once, even when many share a time', async () => {
    const pages = await Promise.all([0, 20, 40, 60].map(offset => list(`?limit=20&offset=${offset}`)));
    expect(pages.map((page: any) => [page.items.length, page.total])).toEqual([[20, 50], [20, 50], [10, 50], [0, 50]]);
    expect(new Set(pages.flatMap((page: any) => page.items.map((item: any) => item.id))).size).toBe(50);
    expect((await list('')).items).toHaveLength(20);
  });

  test('a month starts and ends at midnight in Lagos', async () => {
    const december = await list('?from=2026-12-01&to=2026-12-31');
    expect(december.total).toBe(3);
    expect(december.items.map((item: any) => item.reference)).toEqual(['last-of-december', null, 'first-of-december']);
    expect(december.items[1]).toMatchObject({ label: 'Campaign budget set aside', direction: 'none', exchangeRateNumeric: '1550.000000' });
  });

  test('filters by one type, several types and status', async () => {
    expect((await list('?type=wallet_withdraw')).items).toMatchObject([{ label: 'Withdrawal', direction: 'out' }]);
    expect((await list('?type=internal_debit,wallet_withdraw')).total).toBe(2);
    expect((await list('?status=pending')).total).toBe(1);
  });

  test('refuses bad filters', async () => {
    for (const query of ['type=x', 'status=x', 'from=2026-13-01', 'from=2026-12-02&to=2026-12-01', 'limit=0', 'offset=-1', 'from=2026-12-01&from=2026-12-02']) {
      expect([query, (await get('?' + query)).status]).toEqual([query, 400]);
    }
    for (const query of ['?type=x', '', '?to=2026-12-31', '?from=2020-01-01', '?from=2026-01-01&to=2027-01-01']) expect([query, (await get('/export' + query)).status]).toEqual([query, 400]);
  });

  test('the file holds every filtered row and is not stored by caches', async () => {
    const response = await get('/export?from=2026-12-01&to=2026-12-31');
    expect([response.status, response.headers.get('content-type'), response.headers.get('cache-control'), response.headers.get('content-disposition')])
      .toEqual([200, 'text/csv; charset=utf-8', 'private, no-store', 'attachment; filename="crimfig-transactions.csv"']);
    const lines = (await response.text()).trim().split('\r\n');
    expect(lines).toHaveLength(4);
    expect(lines[1]).toBe('2026-12-31 23:59:59,"Money added","",completed,In,10.00,15500.00,1550,"last-of-december"');
    expect((await (await get('/export' + YEAR)).text()).trim().split('\r\n')).toHaveLength(51);
  });

  test('a list over the limit is refused, not cut short', async () => {
    const busy = await user();
    await pool.query(`insert into billing_transactions(user_id,type,status,provider,amount_usd_cents,created_at) select $1,'ads_earning','completed','internal',1,'2026-12-14T10:00:00Z' from generate_series(1,10000)`, [busy]);
    expect((await (await get('/export' + YEAR, busy)).text()).trim().split('\r\n')).toHaveLength(10001);
    await row(busy, { at: '2026-12-15T10:00:00Z' });
    const refused = await get('/export' + YEAR, busy);
    expect([refused.status, ((await refused.json()) as any).code]).toEqual([400, 'EXPORT_TOO_LONG']);
  });
});
