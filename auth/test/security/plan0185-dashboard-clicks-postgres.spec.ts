import { randomUUID as id } from 'crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import { getTableConfig, PgDialect } from 'drizzle-orm/pg-core';
import { Pool } from 'pg';
import * as schema from '@crimfig/database/schema';
import { AnalyticsService } from '../../../api/ads-api/src/modules/analytics/analytics.service';

const DAY = 86_400_000;
const sum = (rows: any[], key: string) => rows.reduce((total, row) => total + row[key], 0);

test('PLAN0185 channels report valid clicks apart from recorded clicks', async () => {
  const queue: any[][] = [[{ id: 'campaign' }], [
    { source: 'embed', type: 'impression', count: '9' }, { source: 'embed', type: 'click', count: '2' },
    { source: 'mobile_sdk', type: 'click', count: '1' }, { source: null, type: 'click', count: '4' },
    { source: 'embed', type: 'hover', count: '8' },
  ]];
  const db: any = {
    select: () => {
      const rows = queue.shift();
      const chain: any = { then: (resolve: any) => resolve(rows) };
      for (const step of ['from', 'leftJoin', 'where', 'groupBy']) chain[step] = () => chain;
      return chain;
    },
    execute: async () => ({ rows: [{ day: '2026-12-01', source: 'embed', observed: 5, billed: 1 }] }),
  };
  const channels = await new AnalyticsService(db).getDashboardChannelBreakdown('advertiser');
  expect(channels.map(row => [row.channel, row.clicks, row.validClicks])).toEqual([
    ['Websites', 5, 2], ['Mobile Apps', 0, 1], ['Reels & Social Links', 0, 4],
  ]);
});

// Opt-in only, against the same disposable local database as the PLAN-0009 suite. Uses its own schema.
const run = process.env.PLAN0009_PG_URL ? describe : describe.skip;
run('PLAN-0185 dashboard totals on real PostgreSQL', () => {
  const space = 'plan0185';
  const pools: Pool[] = [];
  let pool: Pool, db: any;
  const connect = (timezone: string) => {
    const created = new Pool({ connectionString: process.env.PLAN0009_PG_URL, max: 4, connectionTimeoutMillis: 3000,
      options: `-c search_path=${space} -c timezone=${timezone}` });
    pools.push(created);
    return created;
  };

  beforeAll(async () => {
    const url = new URL(process.env.PLAN0009_PG_URL!);
    if (url.hostname !== '127.0.0.1' || !['25432', '25444', '25452'].includes(url.port) || url.pathname !== '/plan0009_test' || url.username !== 'plan0009test') throw Error('Refusing non-disposable database');
    pool = connect('UTC');
    db = drizzle(pool, { schema });
    await pool.query(`create schema ${space}`);
    const dialect = new PgDialect();
    const literal = (value: any) => typeof value === 'number' || typeof value === 'boolean' ? String(value)
      : "'" + (typeof value === 'object' ? JSON.stringify(value) : String(value)).replace(/'/g, "''") + "'";
    const enums = new Set<string>();
    // Real columns, types and defaults. Constraints are left out: only the read queries are under test.
    for (const table of [schema.adsCampaigns, schema.adsCreatives, schema.adsPlacements, schema.adsServes, schema.adsInteractions,
      schema.adsClicks, schema.billingTransactions, schema.adsSettlementClaims, schema.adsSettlementBatches, schema.adsPromoterSettlementItems,
      schema.adsPromoterEarnings, schema.adsConversions, schema.adsPromoterWebsites, schema.adsPromoterApps, schema.adstationSlots] as any[]) {
      const { name, columns } = getTableConfig(table);
      for (const column of columns as any[]) if (column.enum && !enums.has(column.enum.enumName)) {
        enums.add(column.enum.enumName);
        await pool.query(`create type "${column.enum.enumName}" as enum (${column.enum.enumValues.map(literal).join(',')})`);
      }
      await pool.query(`create table "${name}" (${(columns as any[]).map(column => `"${column.name}" ${column.getSQLType()}` +
        (column.default === undefined ? '' : ' default ' + (column.default?.queryChunks ? dialect.sqlToQuery(column.default).sql : literal(column.default)))).join(',')})`);
    }
  }, 30000);
  afterAll(async () => {
    await pool?.query(`drop schema if exists ${space} cascade`);
    await Promise.all(pools.map(created => created.end()));
  });

  async function advertiser() {
    const owner = id(), campaign = id(), promoter = id();
    await pool.query("insert into ads_campaigns(id,advertiser_id,title,status,budget_usd_cents,remaining_budget_usd_cents) values($1,$2,'Fixture','active',1000,1000)", [campaign, owner]);
    const event = async ({ type = 'click', valid = true, recorded = true, receipt = false, source, at = new Date(Date.now() - 60_000), receiptAt = at }: {
      type?: string; valid?: boolean; recorded?: boolean; receipt?: boolean; source?: string; at?: Date; receiptAt?: Date } = {}) => {
      const serve = id(), interaction = id();
      await pool.query("insert into ads_serves(id,campaign_id,promoter_id,inventory_class,delivery_mode,website_id) values($1,$2,$3,'paid','normal',$4)", [serve, campaign, promoter, source ? null : id()]);
      if (recorded) await pool.query('insert into ads_interactions(id,serve_id,promoter_id,type,source,is_valid,created_at) values($1,$2,$3,$4,$5,$6,$7)',
        [interaction, serve, promoter, type, source ?? 'embed', valid, at]);
      if (receipt) await pool.query('insert into ads_clicks(id,click_id,serve_id,campaign_id,promoter_id,interaction_id,clicked_at,expires_at) values($1,$2,$3,$4,$5,$6,$7,now())',
        [id(), id(), serve, campaign, promoter, recorded ? interaction : null, receiptAt]);
    };
    const spend = (cents: number, at: Date) => pool.query("insert into billing_transactions(id,user_id,type,provider,status,reference,amount_usd_cents,metadata,created_at) values($1,$2,'ads_spend','internal','completed',$3,$4,$5,$6)",
      [id(), owner, id(), cents, JSON.stringify({ campaignId: campaign }), at]);
    const earn = (cents: number, at: Date) => pool.query("insert into ads_promoter_settlement_items(id,promoter_id,clearance_status,earned_usd_cents,created_at) values($1,$2,'cleared',$3,$4)",
      [id(), promoter, cents, at]);
    return { owner, promoter, event, spend, earn };
  }
  async function dashboard(owner: string, database = db) {
    const service = new AnalyticsService(database);
    const [summary, channels, days] = await Promise.all([service.getDashboardSummary(owner), service.getDashboardChannelBreakdown(owner), service.getDashboardTimeseries(owner)]);
    return { summary, channels, days };
  }

  test('invalid clicks and redirects without an event stay out of the channel total', async () => {
    const { owner, event } = await advertiser();
    await event({ valid: false, receipt: true });
    await event({ recorded: false, receipt: true });
    await event({ valid: false, source: 'share_link' });
    await event({ receipt: true });
    await event({ source: 'mobile_sdk' });
    const { summary, channels } = await dashboard(owner);
    expect(summary.performance).toMatchObject({ clicks: 5, validClicks: 2 });
    expect(channels.map(row => row.validClicks)).toEqual([1, 1, 0]);
    expect(channels.map(row => row.clicks)).toEqual([3, 1, 1]);
  });

  test('a click redirected just before the period and saved inside it counts in both totals', async () => {
    const { owner, event } = await advertiser();
    const start = Date.now() - 30 * DAY;
    await event({ receipt: true, at: new Date(start + 60_000), receiptAt: new Date(start - 60_000) });
    const { summary, channels } = await dashboard(owner);
    expect(summary.performance.validClicks).toBe(1);
    expect(sum(channels, 'validClicks')).toBe(1);
  });

  test('the daily data includes the first partial day of the period', async () => {
    const { owner, event, spend } = await advertiser();
    const at = new Date(Date.now() - 30 * DAY + 60_000);
    await event({ at });
    await event({ at, type: 'impression' });
    await spend(250, at);
    const { summary, days } = await dashboard(owner);
    expect(sum(days, 'impressions')).toBe(summary.performance.impressions);
    expect(sum(days, 'clicks')).toBe(summary.performance.clicks);
    expect(sum(days, 'spendUsd')).toBe(summary.financials.totalSpentUsd);
    expect(days[0].date).toBe(summary.startDate.slice(0, 10));
    expect(days.at(-1)!.date).toBe(summary.endDate.slice(0, 10));
    expect(new Set(days.map(row => row.date)).size).toBe(31);
  });

  test('views, clicks and spend share one UTC day whatever the database time zone', async () => {
    const { owner, event, spend } = await advertiser();
    const date = new Date(Date.now() - 5 * DAY).toISOString().slice(0, 10);
    const at = new Date(date + 'T23:30:00Z');
    await event({ at });
    await event({ at, type: 'impression' });
    await spend(100, at);
    const { days } = await dashboard(owner, drizzle(connect('Africa/Lagos'), { schema }));
    expect(days.filter(row => row.impressions || row.clicks || row.spendUsd)).toEqual([
      expect.objectContaining({ date, impressions: 1, clicks: 1, spendUsd: 1 }),
    ]);
  });

  test('promoter daily data includes the first partial day and leaves out invalid and older activity', async () => {
    const { owner, promoter, event, earn } = await advertiser();
    const start = Date.now() - 7 * DAY, at = new Date(start + 60_000), before = new Date(start - 60_000);
    await event({ at, valid: false });
    await event({ at: before });
    await earn(900, before);
    await event({ at });
    await event({ at, type: 'impression' });
    await earn(250, at);
    const { timeseries, performance, earnings, startDate, endDate } = await new AnalyticsService(db).getPromoterDashboardSummary(promoter, owner, '7d');
    expect(performance).toMatchObject({ impressions: 1, clicks: 1, acquisitionsSupported: false });
    expect(earnings.netEarnedUsd).toBe(2.5);
    expect([sum(timeseries, 'impressions'), sum(timeseries, 'clicks'), sum(timeseries, 'earningsUsd')]).toEqual([1, 1, 2.5]);
    expect(timeseries).toHaveLength(8);
    expect([timeseries[0].date, timeseries.at(-1)!.date]).toEqual([startDate.slice(0, 10), endDate.slice(0, 10)]);
  });

  test('promoter views, clicks and earnings share one UTC day whatever the database time zone', async () => {
    const { owner, promoter, event, earn } = await advertiser();
    const date = new Date(Date.now() - 5 * DAY).toISOString().slice(0, 10);
    const at = new Date(date + 'T23:30:00Z');
    await event({ at });
    await event({ at, type: 'impression' });
    await earn(100, at);
    const service = new AnalyticsService(drizzle(connect('Africa/Lagos'), { schema }));
    const { timeseries } = await service.getPromoterDashboardSummary(promoter, owner);
    expect(timeseries.filter(row => row.impressions || row.clicks || row.earningsUsd)).toEqual([
      { date, impressions: 1, clicks: 1, earningsUsd: 1 },
    ]);
  });
});
