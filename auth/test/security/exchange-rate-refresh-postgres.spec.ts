import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Logger } from '@nestjs/common';
import * as schema from '@crimfig/database/schema';
import { ExchangeRateService } from '../../../api/billing-api/src/modules/exchange-rate/exchange-rate.service';
import { ExchangeRateWorker } from '../../../api/billing-api/src/modules/exchange-rate/exchange-rate.worker';
import { PostgresEvidenceSource } from '../../../api/billing-api/src/financial-security/evidence-source';

const run = process.env.FX_REFRESH_PG_URL ? describe : describe.skip;
run('hourly exchange rate refresh on real PostgreSQL', () => {
  const model = 'fx_refresh_model', KEY = 'fixture-key-never-logged';
  /** The CrimFig rate has its own tests. */
  const idle = { refresh: async () => false, alertProblem: async () => null } as any;
  const pools: Pool[] = [], logs: string[] = [];
  let admin: Pool, fetcher: jest.SpyInstance, savedKey: string | undefined;
  const body = (rate: unknown = 1500, changes = {}) => ({ result: 'success', base_code: 'USD', time_last_update_unix: Math.floor(Date.now() / 1000) - 60, rates: { NGN: rate }, ...changes });
  const answer = (make: () => Response | Promise<Response>) => fetcher.mockImplementation(async () => make());
  /** Each copy of the service has its own connections and its own memory. */
  const copy = () => {
    const pool = new Pool({ connectionString: process.env.FX_REFRESH_PG_URL, max: 3, options: `-c search_path=${model}` });
    pools.push(pool);
    const service = new ExchangeRateService(drizzle(pool, { schema }));
    return { pool, service, worker: new ExchangeRateWorker(service, idle) };
  };
  const rows = async () => (await admin.query('SELECT id,usd_to_ngn::float8 AS rate,fetched_at FROM billing_exchange_rates ORDER BY fetched_at')).rows;
  const seed = (minutesOld: number, rate = 1500) => admin.query(`INSERT INTO billing_exchange_rates(usd_to_ngn,source,raw_main_response,fetched_at)
    VALUES($1,'exchangerate_api',$2,now()-$3*interval '1 minute')`, [rate, body(rate), minutesOld]);

  beforeAll(async () => {
    const url = new URL(process.env.FX_REFRESH_PG_URL!);
    if (url.hostname !== '127.0.0.1' || url.port !== '25461' || url.pathname !== '/fx_refresh_test' || url.username !== 'fxrefreshtest') throw new Error('Refusing non-disposable database');
    admin = new Pool({ connectionString: url.href, max: 2, options: `-c search_path=${model}` });
    await admin.query(`CREATE SCHEMA ${model}`);
    await admin.query(`CREATE TYPE exchange_rate_source AS ENUM ('frankfurter','exchangerate_api','stale_fallback','monierate');
      CREATE TABLE billing_exchange_rates(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),usd_to_ngn numeric(18,6) NOT NULL,source exchange_rate_source NOT NULL,
        raw_main_response jsonb,raw_fallback_response jsonb,buy_rate numeric(18,6),sell_rate numeric(18,6),official_rate numeric(18,6),provider_updated_at timestamptz,refused_reason text,accepted_by uuid,requested_by uuid,fetched_at timestamptz NOT NULL DEFAULT now(),created_at timestamptz NOT NULL DEFAULT now())`);
    for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, level).mockImplementation((...parts: unknown[]) => { logs.push(parts.join(' ')); });
  });
  beforeEach(async () => {
    savedKey = process.env.EXCHANGE_RATE_API_KEY; delete process.env.EXCHANGE_RATE_API_KEY;
    await admin.query('TRUNCATE billing_exchange_rates'); logs.length = 0;
    fetcher = jest.spyOn(globalThis, 'fetch'); answer(() => Response.json(body()));
  });
  afterEach(async () => {
    if (savedKey === undefined) delete process.env.EXCHANGE_RATE_API_KEY; else process.env.EXCHANGE_RATE_API_KEY = savedKey;
    fetcher.mockRestore(); jest.useRealTimers();
    for (const pool of pools.splice(0)) await pool.end();
  });
  afterAll(async () => { jest.restoreAllMocks(); await admin?.query(`DROP SCHEMA IF EXISTS ${model} CASCADE`); await admin?.end(); });

  test('a rate over an hour old is replaced; a newer one is left alone', async () => {
    await seed(59);
    const { worker } = copy(); await worker.tick();
    expect(fetcher).not.toHaveBeenCalled(); expect(await rows()).toHaveLength(1);
    await admin.query("UPDATE billing_exchange_rates SET fetched_at=now()-interval '61 minutes'");
    answer(() => Response.json(body(1510.1234567)));
    await worker.tick(); await worker.tick();
    const saved = await rows();
    expect(fetcher).toHaveBeenCalledTimes(1); expect(saved).toHaveLength(2);
    expect(saved[1].rate).toBe(1510.123457); expect(Date.now() - saved[1].fetched_at.getTime()).toBeLessThan(10_000);
  });

  test('an old rate still turns the balance into dollars, and a new one replaces it without a visitor', async () => {
    await seed(25 * 60);
    const { pool, worker } = copy(), evidence = new PostgresEvidenceSource(pool);
    expect(await evidence.nairaPerUsd()).toBeGreaterThan(0);
    await worker.tick();
    expect(await evidence.nairaPerUsd()).toBe(1500);
  });

  test('several copies: one asks the source while the others step aside, and the lock is then free', async () => {
    await seed(120);
    let release!: () => void; const waiting = new Promise<void>(done => { release = done; });
    answer(async () => { await waiting; return Response.json(body(1501)); });
    const [first, ...others] = [copy(), copy(), copy(), copy()];
    const running = first.worker.tick();
    while (!fetcher.mock.calls.length) await new Promise(done => setTimeout(done, 10));
    await Promise.all(others.map(other => other.worker.tick()));
    expect(fetcher).toHaveBeenCalledTimes(1); expect(await rows()).toHaveLength(1);
    release(); await running;
    await Promise.all(others.map(other => other.worker.tick()));
    expect(fetcher).toHaveBeenCalledTimes(1); expect(await rows()).toHaveLength(2);
    await admin.query("UPDATE billing_exchange_rates SET fetched_at=fetched_at-interval '2 hours'");
    await others[0].worker.tick();
    expect(await rows()).toHaveLength(3);
  });

  test('copies that start together save one rate', async () => {
    await Promise.all(Array.from({ length: 5 }, () => copy().worker.tick()));
    expect(await rows()).toHaveLength(1);
  });

  test.each<[string, () => Response | Promise<Response>]>([
    ['no connection', () => { throw new Error(`offline ${KEY}`); }],
    ['an error status', () => new Response(null, { status: 503 })],
    ['an empty body', () => new Response('')],
    ['an empty object', () => Response.json({})],
    ['a missing rate', () => Response.json(body(1500, { rates: {} }))],
    ['a zero rate', () => Response.json(body(0))],
    ['a negative rate', () => Response.json(body(-1500))],
    ['a rate as text', () => Response.json(body('1500'))],
    ['a rate ten times too high', () => Response.json(body(15000))],
    ['a rate ten times too low', () => Response.json(body(150))],
    ['a rate just over the limit', () => Response.json(body(2250.01))],
    ['a rate just under the limit', () => Response.json(body(999.99))],
    ['an old provider time', () => Response.json(body(1500, { time_last_update_unix: Math.floor(Date.now() / 1000) - 86_401 }))],
  ])('%s keeps the last good rate and its age, then the next try works', async (_name, bad) => {
    process.env.EXCHANGE_RATE_API_KEY = KEY;
    await seed(23 * 60); const before = await rows();
    const { worker } = copy(); answer(bad);
    await worker.tick();
    expect(fetcher).toHaveBeenCalledTimes(2); expect(await rows()).toEqual(before);
    expect(logs.some(line => line.includes('tried again'))).toBe(true); expect(logs.join('\n')).not.toContain(KEY);
    answer(() => Response.json(body(1490)));
    await worker.tick();
    expect((await rows()).map(row => row.rate)).toEqual([1500, 1490]);
  });

  test('a refused rate cannot be saved by opening a page either', async () => {
    await seed(25 * 60); await admin.query("UPDATE billing_exchange_rates SET raw_main_response=jsonb_set(raw_main_response,'{time_last_update_unix}','1')");
    answer(() => Response.json(body(15000)));
    await expect(copy().service.getUsdToNgnRate()).rejects.toThrow('fresh persisted');
    expect(await rows()).toHaveLength(1);
  });

  test('a real move inside the limit is accepted', async () => {
    await seed(120); answer(() => Response.json(body(2200)));
    await copy().worker.tick();
    expect((await rows())[1].rate).toBe(2200);
  });

  test('a failed save leaves nothing behind and is tried again', async () => {
    await seed(120);
    await admin.query('ALTER TABLE billing_exchange_rates ADD CONSTRAINT refuse CHECK (usd_to_ngn < 1501)');
    try {
      answer(() => Response.json(body(1502)));
      const { service, worker } = copy(); await worker.tick();
      expect(await rows()).toHaveLength(1); expect((await service.getUsdToNgnRate()).rate).toBe(1500);
      await admin.query('ALTER TABLE billing_exchange_rates DROP CONSTRAINT refuse');
      await worker.tick();
      expect(await rows()).toHaveLength(2); expect((await service.getUsdToNgnRate()).rate).toBe(1502);
    } finally { await admin.query('ALTER TABLE billing_exchange_rates DROP CONSTRAINT IF EXISTS refuse'); }
  });

  test('it runs soon after the start, tries again every 5 minutes, and stops with the service', () => {
    jest.useFakeTimers();
    const refreshIfDue = jest.fn().mockRejectedValue(new Error('offline')), worker = new ExchangeRateWorker({ refreshIfDue } as any, idle);
    const tick = jest.spyOn(worker, 'tick');
    worker.onModuleInit();
    jest.advanceTimersByTime(10_000); expect(tick).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(290_000); expect(tick).toHaveBeenCalledTimes(2);
    worker.onModuleDestroy(); jest.advanceTimersByTime(3_600_000); expect(tick).toHaveBeenCalledTimes(2);
  });
});
