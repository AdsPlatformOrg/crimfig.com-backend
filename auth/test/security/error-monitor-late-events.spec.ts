process.env.DB_HOST ||= '127.0.0.1';
process.env.DB_NAME ||= 'crimfig_test';
process.env.DB_USER ||= 'postgres';
process.env.DB_PASSWORD ||= 'postgres';
process.env.JWT_ACCESS_SECRET ||= 'test-jwt-access-secret';
process.env.JWT_REFRESH_SECRET ||= 'test-jwt-refresh-secret';
process.env.REDIS_URL ||= 'redis://127.0.0.1:6379';
process.env.BREVO_API_KEY ||= 'test-brevo-key';
process.env.ENCRYPTION_KEY ||= '0123456789abcdef0123456789abcdef';

import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from '@crimfig/database/schema';
import { ErrorMonitorService } from '../../src/modules/error-monitor/error-monitor.service';

const sqlFile = (name: string) => readFileSync(resolve(__dirname, '../../../database/migrations', name), 'utf8');
const HOUR = 3_600_000;
const env = { RAILWAY_ENVIRONMENT_NAME: 'production' };
const run = process.env.PLAN0009_PG_URL ? describe : describe.skip;

run('errors that reach the monitor late, on real PostgreSQL', () => {
  let pool: Pool, service: ErrorMonitorService;
  const q = async (text: string, values: unknown[] = []) => (await pool.query(text, values)).rows;
  const send = (occurredAt: string | undefined, over: Record<string, unknown> = {}) =>
    service.ingestRawEvent({
      service: 'billing-api', environment: 'production', source: 'server', httpMethod: 'GET',
      route: '/api/v1/wallet', statusCode: 500, requestId: randomUUID(), sourceEventId: randomUUID(), occurredAt, ...over,
    }, env);

  beforeAll(async () => {
    const url = new URL(process.env.PLAN0009_PG_URL!);
    if (url.hostname !== '127.0.0.1' || url.port !== '25456' || url.pathname !== '/plan0009_test' || url.username !== 'plan0009test') throw Error('Disposable PostgreSQL required');
    pool = new Pool({ connectionString: url.href, max: 4, statement_timeout: 10000 });
    await q(sqlFile('0024_platform_error_monitor.sql'));
    const receipts = sqlFile('0026_delivery_authority_recovery_and_evidence.sql');
    await q(receipts.match(/CREATE TABLE IF NOT EXISTS error_monitor_ingest_receipts \([\s\S]*?\n\);/)![0]);
    for (const change of sqlFile('0031_error_request_diagnostics.sql').match(/ALTER TABLE error_monitor_occurrences[^;]*;/g)!) await q(change);
    service = new ErrorMonitorService(drizzle(pool, { schema }) as any, {} as any);
  });
  beforeEach(() => q('TRUNCATE error_monitor_groups,error_monitor_sources,error_monitor_ingest_receipts CASCADE'));
  afterAll(() => pool?.end());

  const group = async () => (await q('SELECT * FROM error_monitor_groups'))[0];
  const source = async () => (await service.listSources('production')).find(s => s.service === 'billing-api')!;

  it('dates a late error when it happened and does not call the service active', async () => {
    const old = new Date(Date.now() - 72 * HOUR);
    await send(old.toISOString());
    expect((await group()).first_seen_at).toEqual(old);
    expect((await group()).last_seen_at).toEqual(old);
    expect((await q('SELECT occurred_at FROM error_monitor_occurrences'))[0].occurred_at).toEqual(old);
    expect((await source()).status).toBe('stale');
    expect((await service.getSummary({ timeRange: '24h' })).totalGroups).toBe(0);
  });

  it('keeps the newest time and request when an older error arrives after it', async () => {
    const recent = new Date(Date.now() - HOUR), old = new Date(Date.now() - 48 * HOUR), requestId = randomUUID();
    await send(recent.toISOString(), { requestId });
    await send(old.toISOString());
    const row = await group();
    expect(row.occurrence_count).toBe(2);
    expect(row.first_seen_at).toEqual(old);
    expect(row.last_seen_at).toEqual(recent);
    expect(row.last_request_id).toBe(requestId);
    const now = await source();
    expect(now.status).toBe('active');
    expect(new Date(now.lastEventAt!)).toEqual(recent);
  });

  it('uses the arrival time when the time is missing or in the future', async () => {
    const before = Date.now();
    await send(undefined);
    await send(new Date(Date.now() + 48 * HOUR).toISOString());
    for (const row of await q('SELECT occurred_at FROM error_monitor_occurrences')) {
      expect(row.occurred_at.getTime()).toBeGreaterThanOrEqual(before);
      expect(row.occurred_at.getTime()).toBeLessThanOrEqual(Date.now());
    }
  });
});
