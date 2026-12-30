import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { getTableConfig, PgDialect } from 'drizzle-orm/pg-core';
import * as schema from '@crimfig/database/schema';
import { AdvertiserMilestonesService } from '../../../api/ads-api/src/modules/advertiser-milestones/advertiser-milestones.service';
import { CampaignsService } from '../../../api/ads-api/src/modules/campaigns/campaigns.service';
import { ModerationService } from '../../../api/ads-api/src/modules/moderation/moderation.service';

const run = process.env.PLAN0009_PG_URL ? describe : describe.skip;

/**
 * Real campaign, moderation and bonus credit services on a throwaway PostgreSQL database.
 * Only the staff role lookup and the Billing wallet call are stand-ins.
 */
run('bonus credit is held once per campaign across reviews', () => {
  let pool: Pool;
  let db: any;
  let campaigns: CampaignsService;
  let moderation: ModerationService;
  const dialect = new PgDialect();
  const quote = (v: string) => '"' + v.replace(/"/g, '""') + '"';
  const literal = (v: any): string =>
    v === null ? 'null' : typeof v === 'number' || typeof v === 'boolean' ? String(v) : "'" + String(v).replace(/'/g, "''") + "'";
  const defaultSql = (value: any) => {
    if (value && typeof value === 'object' && 'queryChunks' in value) {
      const query = dialect.sqlToQuery(value);
      return query.sql.replace(/\$(\d+)/g, (_m, index) => literal(query.params[Number(index) - 1]));
    }
    return literal(value && typeof value === 'object' ? JSON.stringify(value) : value);
  };

  beforeAll(async () => {
    const url = new URL(process.env.PLAN0009_PG_URL!);
    if (url.hostname !== '127.0.0.1' || url.pathname !== '/plan0009_test' || url.username !== 'plan0009test') {
      throw new Error('Refusing non-disposable database');
    }
    pool = new Pool({ connectionString: url.href, max: 10, statement_timeout: 10000 });
    db = drizzle(pool, { schema });
    await pool.query(`CREATE TABLE IF NOT EXISTS users(id uuid PRIMARY KEY, email text, status text NOT NULL DEFAULT 'ACTIVE', created_at timestamptz NOT NULL DEFAULT now())`);
    const tables = [
      schema.billingWallets, schema.billingTransactions, schema.adsCampaigns, schema.adsCreativeStacks, schema.adsCreatives,
      schema.adsCampaignEscrows, schema.adsCampaignChanges, schema.adsCampaignMutations, schema.adsCampaignSubmissions,
      schema.adsMediaAssets, schema.crimfigGeoTargets, schema.adsPromoters, schema.adsPromoterWebsites, schema.adstationSlots,
      schema.adsPlacements, schema.adsServes, schema.adsInteractions, schema.adsModerationDecisions,
      schema.billingProviderEvents, schema.adsAuctionDecisions, schema.adsClicks, schema.adsSettlementClaims, schema.adsSettlementBatches,
      schema.adsPromoterSettlementItems, schema.adsSettlementRebates, schema.adsOpportunityReservations,
      schema.advertiserAchievements, schema.advertiserPromoBudget, schema.rewardsFund, schema.rewardsFundLedger, schema.rewardsFundSettings,
      schema.platformRoles, schema.platformUserRoleGrants, schema.securityEmails, schema.adsCampaignCategoryChanges,
    ];
    const enums = new Set<string>();
    for (const table of tables) {
      const config = getTableConfig(table as any);
      for (const column of config.columns as any[]) {
        if (column.enum && !enums.has(column.enum.enumName)) {
          enums.add(column.enum.enumName);
          await pool.query(`DO $$ BEGIN CREATE TYPE ${quote(column.enum.enumName)} AS ENUM (${column.enum.enumValues.map(literal).join(',')}); EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
        }
      }
      const columns = config.columns.map((c: any) =>
        `${quote(c.name)} ${c.getSQLType()}${c.primary ? ' PRIMARY KEY' : ''}${c.notNull ? ' NOT NULL' : ''}${c.isUnique ? ' UNIQUE' : ''}${c.default !== undefined ? ' DEFAULT ' + defaultSql(c.default) : ''}`);
      for (const u of config.uniqueConstraints) columns.push(`UNIQUE (${u.columns.map((c: any) => quote(c.name)).join(',')})`);
      await pool.query(`CREATE TABLE IF NOT EXISTS ${quote(config.name)} (${columns.join(',')})`);
    }
    for (const mig of ['0052_advertiser_recognition.sql', '0053_plan0154_rewards_and_bonus_credit.sql', '0056_cfig_conversion_reserve.sql', '0057_plan0155_rewards_accounting_invariants.sql']) {
      await pool.query(readFileSync(resolve(__dirname, '../../../database/migrations', mig), 'utf8'));
    }
    const milestones = new AdvertiserMilestonesService(db);
    const wallet = {
      lockCampaignBudget: async () => ({ transactionId: randomUUID(), operationId: 'test-operation', escrow: { id: randomUUID(), status: 'active' } }),
    };
    campaigns = new CampaignsService(db, wallet as any, { replaceTargets: async () => {} } as any, milestones);
    moderation = new ModerationService(db, { rolesFor: async () => ['super_admin'] } as any);
  }, 60000);

  afterAll(async () => { await pool?.end(); });

  async function setup(budgetCents: number, grants: number[]) {
    const [owner, reviewer] = [randomUUID(), randomUUID()];
    for (const id of [owner, reviewer]) await pool.query('INSERT INTO users(id,email) VALUES($1,$2)', [id, `${id}@crimfig.test`]);
    for (const [i, cents] of grants.entries()) {
      await pool.query(
        `INSERT INTO advertiser_bonus_credits(advertiser_id,milestone_id,request_id,policy_version,qualifying_spend_cents,credit_cents,remaining_credit_cents,claimed_at)
         VALUES($1,$2,$3,'test',0,$4,$4,now() + $5 * interval '1 second')`, [owner, `TIER_${i}`, randomUUID(), cents, i]);
    }
    const [campaign] = await db.insert(schema.adsCampaigns).values({
      advertiserId: owner, title: 'Bonus campaign', budgetUsdCents: budgetCents, remainingBudgetUsdCents: budgetCents,
      isBonusDelivery: true, pricingModel: 'cpm', pricingVersion: 2, costPerImpressionUsdCents: 50, status: 'draft', moderationStatus: 'draft', contentRevision: 1,
    }).returning();
    const [stack] = await db.insert(schema.adsCreativeStacks).values({ campaignId: campaign.id, name: 'Main', position: 1 }).returning();
    const [asset] = await db.insert(schema.adsMediaAssets).values({
      ownerId: owner, status: 'ready', mimeType: 'image/png', bytes: 100, width: 300, height: 250,
      storageKey: `test/${randomUUID()}`, cdnUrl: 'https://media.crimfig.test/ad.png', sha256: 'a'.repeat(64),
    }).returning();
    const [creative] = await db.insert(schema.adsCreatives).values({
      campaignId: campaign.id, adStackId: stack.id, adType: 'image', adFormat: 'card', headline: 'Offer',
      destinationUrl: 'https://example.test/', mediaAssetId: asset.id, imageUrl: 'https://media.crimfig.test/ad.png', status: 'active',
    }).returning();
    return { owner, reviewer, id: campaign.id as string, stackId: stack.id as string, creativeId: creative.id as string };
  }
  type Ctx = Awaited<ReturnType<typeof setup>>;

  const read = async (c: Ctx) => (await db.select().from(schema.adsCampaigns)).find((r: any) => r.id === c.id);
  const control = async (c: Ctx) => ({ expectedRevision: (await read(c)).contentRevision, requestId: randomUUID() });
  const submit = async (c: Ctx) => campaigns.submitForReview(c.id, c.owner, await control(c));
  async function beginEdit(c: Ctx) {
    return campaigns.beginEdit(c.id, c.owner, { ...(await control(c)), submissionId: (await read(c)).currentSubmissionId });
  }
  async function decide(c: Ctx, type: 'creative' | 'stack' | 'campaign', target: string, stage: 'primary' | 'manager', decision: string) {
    const row = await read(c);
    return (moderation as any).decide(c.id, type, target, stage, {
      reviewerId: c.reviewer, decision, submissionId: row.currentSubmissionId, expectedRevision: row.contentRevision,
      requestId: randomUUID(), ...(decision === 'rejected' ? { note: 'Please change the picture.' } : {}),
    });
  }
  const reject = (c: Ctx) => decide(c, 'campaign', c.id, 'primary', 'rejected');
  async function approve(c: Ctx) {
    for (const stage of ['primary', 'manager'] as const) {
      await decide(c, 'creative', c.creativeId, stage, 'approved');
      await decide(c, 'stack', c.stackId, stage, 'approved');
      await decide(c, 'campaign', c.id, stage, 'approved');
    }
    expect((await read(c)).status).toBe('active');
  }
  /** The same money columns DeliveryService writes when counted views use whole cents. */
  async function spend(c: Ctx, cents: number) {
    await pool.query(
      `WITH a AS (UPDATE advertiser_bonus_campaign_allocations SET reserved_cents=reserved_cents-$2, consumed_cents=consumed_cents+$2, consumed_microusd=consumed_microusd+$2::bigint*10000 WHERE campaign_id=$1 RETURNING credit_id)
       UPDATE advertiser_bonus_credits SET reserved_credit_cents=reserved_credit_cents-$2, consumed_credit_cents=consumed_credit_cents+$2 WHERE id IN (SELECT credit_id FROM a)`, [c.id, cents]);
    await pool.query('UPDATE ads_campaigns SET bonus_spent_cents=bonus_spent_cents+$2, remaining_budget_usd_cents=remaining_budget_usd_cents-$2 WHERE id=$1', [c.id, cents]);
  }
  async function money(c: Ctx) {
    const [credit] = (await pool.query(
      `SELECT sum(remaining_credit_cents)::int available, sum(reserved_credit_cents)::int held, sum(consumed_credit_cents)::int spent FROM advertiser_bonus_credits WHERE advertiser_id=$1`, [c.owner])).rows;
    const [alloc] = (await pool.query(
      `SELECT coalesce(sum(reserved_cents),0)::int held FROM advertiser_bonus_campaign_allocations WHERE campaign_id=$1`, [c.id])).rows;
    const row = await read(c);
    return { ...credit, campaignHeld: alloc.held, campaignShows: row.bonusReservedCents - row.bonusSpentCents };
  }

  it('holds the budget once when a rejected campaign is resubmitted', async () => {
    const c = await setup(500, [1500]);
    await submit(c);
    expect(await money(c)).toEqual({ available: 1000, held: 500, spent: 0, campaignHeld: 500, campaignShows: 500 });
    await reject(c); await beginEdit(c); await submit(c);
    expect(await money(c)).toEqual({ available: 1000, held: 500, spent: 0, campaignHeld: 500, campaignShows: 500 });
  });

  it('lets a rejected campaign be resubmitted when its budget used all the credit', async () => {
    const c = await setup(500, [500]);
    await submit(c); await reject(c); await beginEdit(c); await submit(c);
    expect(await money(c)).toEqual({ available: 0, held: 500, spent: 0, campaignHeld: 500, campaignShows: 500 });
  });

  it('holds the budget once when an approved campaign restarts review', async () => {
    const c = await setup(500, [1500]);
    await submit(c); await approve(c); await beginEdit(c); await submit(c);
    expect(await money(c)).toEqual({ available: 1000, held: 500, spent: 0, campaignHeld: 500, campaignShows: 500 });
  });

  it('holds only the unspent budget when a partly spent campaign restarts review', async () => {
    const c = await setup(500, [1500]);
    await submit(c); await approve(c); await spend(c, 120); await beginEdit(c); await submit(c);
    expect(await money(c)).toEqual({ available: 1000, held: 380, spent: 120, campaignHeld: 380, campaignShows: 380 });
  });

  it('holds the budget once when the campaign is paused before editing', async () => {
    const c = await setup(500, [1500]);
    await submit(c); await approve(c);
    await campaigns.updateStatus(c.id, c.owner, 'paused');
    expect(await money(c)).toMatchObject({ available: 1500, held: 0 });
    await beginEdit(c); await submit(c);
    expect(await money(c)).toEqual({ available: 1000, held: 500, spent: 0, campaignHeld: 500, campaignShows: 500 });
  });

  it('holds only the unspent budget when a partly spent campaign is paused before editing', async () => {
    const c = await setup(500, [1500]);
    await submit(c); await approve(c); await spend(c, 120);
    await campaigns.updateStatus(c.id, c.owner, 'paused');
    expect(await money(c)).toMatchObject({ available: 1380, held: 0, spent: 120 });
    await beginEdit(c); await submit(c);
    expect(await money(c)).toEqual({ available: 1000, held: 380, spent: 120, campaignHeld: 380, campaignShows: 380 });
  });

  it('holds the budget once when the same submission is sent again', async () => {
    const c = await setup(500, [1500]);
    const same = await control(c);
    await Promise.all([1, 2, 3].map(() => campaigns.submitForReview(c.id, c.owner, same)));
    await campaigns.submitForReview(c.id, c.owner, same);
    await reject(c); await beginEdit(c);
    const again = await control(c);
    await Promise.all([1, 2, 3].map(() => campaigns.submitForReview(c.id, c.owner, again)));
    expect(await money(c)).toEqual({ available: 1000, held: 500, spent: 0, campaignHeld: 500, campaignShows: 500 });
  });

  it('emails each reviewer once for each submission, even when it is sent again', async () => {
    const c = await setup(500, [1500]);
    await pool.query("INSERT INTO platform_roles(key,label,scopes) VALUES('ads_admin','Ads Administrator',ARRAY['ads']) ON CONFLICT DO NOTHING");
    await pool.query("INSERT INTO platform_user_role_grants(id,user_id,role_key,scope,state,source) VALUES(gen_random_uuid(),$1,'ads_admin','ads','active','fixture')", [c.reviewer]);
    const emails = async () => (await pool.query("SELECT kind,detail FROM security_email_outbox WHERE user_id=$1 ORDER BY created_at", [c.reviewer])).rows;
    const same = await control(c);
    await Promise.all([1, 2, 3].map(() => campaigns.submitForReview(c.id, c.owner, same)));
    expect(await emails()).toEqual([{ kind: 'review_requested', detail: { submissionId: (await read(c)).currentSubmissionId, campaignId: c.id, title: 'Bonus campaign', newAds: 0 } }]);
    await reject(c); await beginEdit(c); await submit(c);
    expect(await emails()).toHaveLength(2);
  });

  it('gives all unspent credit back when a resubmitted campaign is paused', async () => {
    const c = await setup(500, [1500]);
    await submit(c); await reject(c); await beginEdit(c); await submit(c);
    await campaigns.updateStatus(c.id, c.owner, 'paused');
    expect(await money(c)).toEqual({ available: 1500, held: 0, spent: 0, campaignHeld: 0, campaignShows: 0 });
  });

  it.each([[800, 700], [600, 900]])('holds the new budget when it changes to %i cents before resubmitting', async (cents, available) => {
    const c = await setup(700, [1000, 500]);
    await submit(c); await reject(c); await beginEdit(c);
    await campaigns.saveCampaign(c.id, c.owner, { ...(await control(c)), budgetUsd: cents / 100 });
    await submit(c);
    expect(await money(c)).toEqual({ available, held: cents, spent: 0, campaignHeld: cents, campaignShows: cents });
  });

  it('gives the credit back when the campaign switches to wallet money', async () => {
    const c = await setup(500, [1500]);
    await submit(c); await reject(c); await beginEdit(c);
    await campaigns.saveCampaign(c.id, c.owner, { ...(await control(c)), useBonusCredit: false });
    await submit(c);
    expect(await money(c)).toEqual({ available: 1500, held: 0, spent: 0, campaignHeld: 0, campaignShows: 0 });
  });

  it('keeps a campaign editable after a submission is refused for too little credit', async () => {
    const c = await setup(800, [500]);
    await expect(submit(c)).rejects.toThrow(/Insufficient bonus ad credit/);
    expect(await money(c)).toEqual({ available: 500, held: 0, spent: 0, campaignHeld: 0, campaignShows: 0 });
    await campaigns.saveCampaign(c.id, c.owner, { ...(await control(c)), budgetUsd: 5 });
    await submit(c);
    expect(await money(c)).toMatchObject({ available: 0, held: 500, campaignShows: 500 });
  });

  /** Recreate the damage the old code left: one more budget held than the campaign shows. */
  const holdExtra = (c: Ctx, cents: number) => pool.query(
    `WITH a AS (UPDATE advertiser_bonus_campaign_allocations SET allocated_cents=allocated_cents+$2, reserved_cents=reserved_cents+$2 WHERE campaign_id=$1 RETURNING credit_id)
     UPDATE advertiser_bonus_credits SET remaining_credit_cents=remaining_credit_cents-$2, reserved_credit_cents=reserved_credit_cents+$2 WHERE id IN (SELECT credit_id FROM a)`, [c.id, cents]);

  it('returns credit the old code held twice when the campaign is next submitted', async () => {
    const c = await setup(500, [1500]);
    await submit(c); await holdExtra(c, 500);
    expect(await money(c)).toMatchObject({ available: 500, held: 1000 });
    await reject(c); await beginEdit(c); await submit(c);
    expect(await money(c)).toEqual({ available: 1000, held: 500, spent: 0, campaignHeld: 500, campaignShows: 500 });
  });

  it('accepts the same request again once there is enough credit', async () => {
    const c = await setup(800, [500]);
    const same = await control(c);
    await expect(campaigns.submitForReview(c.id, c.owner, same)).rejects.toThrow(/Insufficient bonus ad credit/);
    await pool.query('UPDATE advertiser_bonus_credits SET credit_cents=1000, remaining_credit_cents=1000 WHERE advertiser_id=$1', [c.owner]);
    await campaigns.submitForReview(c.id, c.owner, same);
    expect(await money(c)).toEqual({ available: 200, held: 800, spent: 0, campaignHeld: 800, campaignShows: 800 });
  });

  it('finds campaigns already holding extra credit or locked by a refusal, and leaves healthy ones out', async () => {
    const check = readFileSync(resolve(__dirname, '../../../scripts/bonus-credit-held-check.sql'), 'utf8');
    const [healthy, extra, locked] = [await setup(500, [1500]), await setup(500, [1500]), await setup(500, [1500])];
    await submit(healthy); await submit(extra);
    await holdExtra(extra, 500);
    const [stuck] = await db.insert(schema.adsCampaignSubmissions).values({
      campaignId: locked.id, actorId: locked.owner, requestId: randomUUID(), contentRevision: 1, fingerprint: 'x', snapshot: {}, snapshotHash: 'x',
      state: 'funding_pending', createdAt: new Date(Date.now() - 3600_000),
    }).returning();
    await pool.query('UPDATE ads_campaigns SET submission_intent_id=$2 WHERE id=$1', [locked.id, stuck.id]);
    const found = (await pool.query(check)).rows;
    expect(found.find(r => r.campaign_id === healthy.id)).toBeUndefined();
    expect(found.find(r => r.campaign_id === extra.id)).toMatchObject({ held_cents: 1000, shown_cents: 500, extra_held_cents: 500, locked_after_refusal: false });
    expect(found.find(r => r.campaign_id === locked.id)).toMatchObject({ extra_held_cents: 0, locked_after_refusal: true });
  });
});
