import { VerificationService } from '../../../api/ads-api/src/modules/verification/verification.service';
import {AdminHouseAdsController} from '../../../api/ads-api/src/modules/delivery/admin-house-ads.controller';
import { AuthService } from '../../src/modules/auth/auth.service';
import { applyEventCashRebates, restoreOverturnedEventCash } from '../../../api/ads-api/src/event-cash-rebate-reconciliation';
import { CronJobRegistry, CronLeaseLostError } from '../../../api/ads-api/src/modules/scheduling/cron-job-registry';
import { CronJobStateRepository } from '../../../api/ads-api/src/modules/scheduling/cron-job-state.repository';
import { CronExecutionCoordinator } from '../../../api/ads-api/src/modules/scheduling/cron-execution-coordinator.service';
import { AdsCronSchedulerService } from '../../../api/ads-api/src/modules/scheduling/ads-cron-scheduler.service';
import { CpcProcessingJob } from '../../../api/ads-api/src/modules/scheduling/jobs/cpc-processing.job';
import { TrafficQualityJob } from '../../../api/ads-api/src/modules/scheduling/jobs/traffic-quality.job';
import { RollingFraudAuditJob } from '../../../api/ads-api/src/modules/scheduling/jobs/rolling-fraud-audit.job';
import { Day15AuditJob } from '../../../api/ads-api/src/modules/scheduling/jobs/day-15-audit.job';
import { Day30AuditJob } from '../../../api/ads-api/src/modules/scheduling/jobs/day-30-audit.job';
import { RewardsReconciliationJob } from '../../../api/ads-api/src/modules/scheduling/jobs/rewards-reconciliation.job';
import { SchedulingMonitorController } from '../../../api/ads-api/src/modules/scheduling/scheduling-monitor.controller';
import { houseCfigCorrectionPreview, reconcileHouseCfigCorrections } from '../../../api/ads-api/src/house-cfig-correction-preview';
import { paidPointsCorrectionPreview, reconcilePaidPointsCorrections, recordPaidPointsCorrectionObservations } from '../../../api/ads-api/src/paid-points-correction-preview';
import { evidenceSignature } from '../../../shared/src/ad-authority-policy';
import { runClickAuditWindows } from '../../../api/ads-api/src/scheduled-click-audits';
import { ReportsController } from '../../../api/ads-api/src/modules/analytics/reports.controller';
import { ReportsService } from '../../../api/ads-api/src/modules/analytics/reports.service';
import { AdOpportunityWorker } from '../../../api/billing-api/src/modules/ecosystem/ad-opportunity.worker';
import { AnalyticsController } from '../../../api/ads-api/src/modules/analytics/analytics.controller';
import { AnalyticsService } from '../../../api/ads-api/src/modules/analytics/analytics.service';
import { AdsOperationsController } from '../../../api/ads-api/src/modules/ads-operations/ads-operations.controller';
import { DeliveryController } from '../../../api/ads-api/src/modules/delivery/delivery.controller';
import { DeliveryService, HOUSE_PLACEMENT_UUID } from '../../../api/ads-api/src/modules/delivery/delivery.service';
import { ClickAuditController } from '../../../api/ads-api/src/modules/analytics/click-audit.controller';
import { AuctionEngineService } from '../../../api/ads-api/src/modules/delivery/auction-engine.service';
import { ImpressionTokenService } from '../../../api/ads-api/src/modules/delivery/impression-token.service';
import { FraudRulesService } from '../../../api/ads-api/src/modules/verification/fraud-rules.service';
import { EvidenceService } from '../../../api/ads-api/src/modules/delivery/evidence.service';
import { AdOpportunityController } from '../../../api/billing-api/src/modules/ecosystem/ad-opportunity.controller';
import { AdOpportunityService } from '../../../api/billing-api/src/modules/ecosystem/ad-opportunity.service';
import { computeEffectiveHourlyAllowanceNanos } from '../../../api/billing-api/src/modules/ecosystem/adaptive-pacing';
import { OpportunityClient, OpportunityConflictError } from '../../../api/ads-api/src/modules/billing/opportunity-client';
import { ConfigService } from '@nestjs/config';
import { eventPriceNanos, reservePriceMicrosForModel } from '../../../api/ads-api/src/modules/delivery/pricing-contract';
import { AdsOperationsService } from '../../../api/ads-api/src/modules/ads-operations/ads-operations.service';
import { PublisherInventoryController } from '../../../api/ads-api/src/modules/publisher-inventory/publisher-inventory.controller';
import { PublisherSlotsService } from '../../../api/ads-api/src/modules/publisher-inventory/publisher-slots.service';
import { AdminPerformanceController } from '../../../api/ads-api/src/modules/delivery/admin-performance.controller';
import { DATABASE_TOKEN } from '../../../api/ads-api/src/modules/database/database.module';
import { CampaignsController } from '../../../api/ads-api/src/modules/campaigns/campaigns.controller';
import { CampaignsService } from '../../../api/ads-api/src/modules/campaigns/campaigns.service';
import { Module, ValidationPipe } from '@nestjs/common';
import { NestFactory, Reflector } from '@nestjs/core';
import { AdstationController } from '../../../api/ads-api/src/modules/adstation/adstation.controller';
import { AdstationService } from '../../../api/ads-api/src/modules/adstation/adstation.service';
import { UploadsService } from '../../../api/ads-api/src/modules/uploads/uploads.service';
import { SetupChecksService } from '../../../api/ads-api/src/modules/adstation/setup-checks.service';
import { AdsAccessGuard } from '../../../api/ads-api/src/modules/security/ads-access.guard';
import { AdsStaffGrants } from '../../../api/ads-api/src/modules/security/ads-staff-grants';
import { AdRejectionService } from '../../../api/billing-api/src/modules/ecosystem/ad-rejection.service';
import { AdClearanceService } from '../../../api/billing-api/src/modules/ecosystem/ad-clearance.service';
import { AdClearanceWorker } from '../../../api/billing-api/src/modules/ecosystem/ad-clearance.worker';
import { AdSettlementService } from '../../../api/billing-api/src/modules/ecosystem/ad-settlement.service';
import { SubscriptionPaymentsService } from '../../../api/billing-api/src/modules/subscriptions/subscription-payments.service';
import { APP_PLANS } from '../../../api/billing-api/src/modules/subscriptions/subscription-catalog';
import { SubscriptionRenewalWorker } from '../../../api/billing-api/src/modules/subscriptions/subscription-renewal.worker';
import { WebhooksService } from '../../../api/billing-api/src/modules/webhooks/webhooks.service';
import { WithdrawalDispatchService } from '../../../api/billing-api/src/modules/withdrawals/withdrawal-dispatch.service';
import { CrimfigRateService } from '../../../api/billing-api/src/modules/exchange-rate/crimfig-rate.service';
import { fixedRate, fixedRates, providerRow } from './crimfig-rate.fixture';
import { ExchangeRateService } from '../../../api/billing-api/src/modules/exchange-rate/exchange-rate.service';
import { WithdrawalLedgerService } from '../../../api/billing-api/src/modules/withdrawals/withdrawal-ledger.service';
import { TokensService } from '../../src/modules/tokens/tokens.service';
import { JwtService } from '@nestjs/jwt';
import { CampaignEscrowService } from '../../../api/billing-api/src/modules/ecosystem/campaign-escrow.service';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { getTableConfig, PgDialect } from 'drizzle-orm/pg-core';
import { eq, getTableName } from 'drizzle-orm';
import { randomUUID, createHash } from 'crypto';
import { spawn } from 'child_process';
import { resolve } from 'path';
import { readFileSync } from 'fs';
import { createServer } from 'http';
import { PaystackService } from '../../../api/billing-api/src/modules/providers/paystack.service';
import { OAuthService } from '../../src/modules/oauth/oauth.service';
import * as argon2 from 'argon2';
import * as schema from '@crimfig/database/schema';
import { PromotersService } from '../../../api/ads-api/src/modules/promoters/promoters.service';
import { WalletService } from '../../../api/billing-api/src/modules/wallet/wallet.service';

jest.mock('../../src/config/config', () => ({ config: { JWT: { ACCESS_SECRET: 'postgres-test-only-signing-secret', ACCESS_EXPIRES_IN: '2m', REFRESH_EXPIRES_DAYS: 30 },
  REDIS: { URL: process.env.PLAN0009_REDIS_URL || 'redis://127.0.0.1:26379' }, OAUTH: { AUTH_CODE_EXPIRES_SECONDS: 2, ISSUER: 'https://auth.example.test' }, IS_PRODUCTION: false } }));

// Opt-in only. Refuse any endpoint other than the dedicated local disposable cluster/database.
const run = process.env.PLAN0009_PG_URL ? describe : describe.skip;
run('PLAN-0009 real PostgreSQL funding, session and escrow boundaries', () => {
  let pool: Pool, db: any, owner: string, rateId: string;
  const dialect = new PgDialect();
  const quote = (value: string) => '"' + value.replace(/"/g, '""') + '"';
  const literal = (value: any): string => value === null ? 'null' : typeof value === 'number' || typeof value === 'boolean' ? String(value) : "'" + String(value).replace(/'/g, "''") + "'";
  const defaultSql = (value: any) => {
    if (value && typeof value === 'object' && 'queryChunks' in value) {
      const query = dialect.sqlToQuery(value);
      return query.sql.replace(/\$(\d+)/g, (_match, index) => literal(query.params[Number(index)-1]));
    }
    return literal(value);
  };
  const setPaidAds = (enabled: boolean) => pool.query("insert into program_feature_switches(key, enabled) values('paid_ads', $1) on conflict (key) do update set enabled = $1", [enabled]);
  beforeAll(async () => {
    const url = new URL(process.env.PLAN0009_PG_URL!);
    if (url.hostname !== '127.0.0.1' || !['25432', '25444', '25452'].includes(url.port) || url.pathname !== '/plan0009_test' || url.username !== 'plan0009test') throw Error('Refusing non-disposable database');
    if (process.env.PLAN0009_REDIS_URL) {
      const redisUrl = new URL(process.env.PLAN0009_REDIS_URL);
      if (redisUrl.protocol !== 'redis:' || redisUrl.hostname !== '127.0.0.1' || redisUrl.port !== '26379' || !redisUrl.password) throw Error('Refusing non-disposable Redis');
    }
    pool = new Pool({ connectionString: url.href, max: 12, connectionTimeoutMillis: 3000 });
    db = drizzle(pool, { schema });
    await pool.query("create table users(id uuid primary key,email text not null,status text not null,is_email_verified boolean default false,preferred_locale text default 'en')");
    await pool.query('create table apps(id uuid primary key)');
    // Actual Drizzle columns/defaults/enums/unique constraints/FKs, not the serialized mock adapter.
    // User identity is a minimal FK fixture; no production migrations or existing records are used.
    const tables = [schema.billingExchangeRates, schema.billingRateChecks, schema.billingWallets, schema.billingTransactions, schema.billingWithdrawalHolds, schema.billingSavedCards, schema.billingProviderEvents, schema.refreshTokens, schema.adsCampaigns, schema.adsCampaignEscrows, schema.billingBankAccounts, schema.billingWithdrawalRequests, schema.securityEmails, schema.billingSubscriptions, schema.adsCreativeStacks, schema.adsCreatives, schema.adsCampaignSubmissions, schema.adsCampaignMutations, schema.adsCampaignChanges, schema.adsPromoters, schema.adsReelsConsents, schema.adsPromoterWebsites, schema.adsPromoterApps, schema.adstationSlots, schema.adstationDirectCampaigns, schema.adsSupplyStateHistory, schema.adsTrafficControls, schema.adsEvidenceRecords, schema.adsPlacements, schema.adsServes, schema.adsInteractions, schema.adsPublisherTrafficAssessments, schema.adsClickQuarantineCohorts, schema.adsClickHoldEvents, schema.adsClicks, schema.adsAuctionDecisions, schema.adsOpportunityReservations, schema.adsEventAssessments, schema.adsSettlementBatches, schema.adsPromoterSettlementItems, schema.adsSettlementClaims, schema.adsSettlementCarries, schema.adsDeepAuditRuns, schema.adsSettlementRebates, schema.adsPromoterPenalties, schema.oauthClients, schema.bonusPromoImpressions];
    const enums = new Set<string>();
    tables.splice(tables.indexOf(schema.adstationDirectCampaigns) + 1, 0, schema.adstationAdEvents as any);
    tables.splice(tables.indexOf(schema.adsCreatives), 0, schema.adsMediaAssets as any, schema.crimfigGeoTargets as any, schema.adsHouseCreatives as any);
    for (const table of tables) for (const col of getTableConfig(table).columns as any[]) {
      if (col.enum && !enums.has(col.enum.enumName)) {
        enums.add(col.enum.enumName); await pool.query(`create type ${quote(col.enum.enumName)} as enum (${col.enum.enumValues.map(literal).join(',')})`);
      }
    }
    for (const table of tables) {
      const config = getTableConfig(table);
      const columns = config.columns.map((col: any) => `${quote(col.name)} ${col.getSQLType()}${col.primary?' primary key':''}${col.notNull?' not null':''}${col.isUnique?' unique':''}${col.default!==undefined?' default '+(col.getSQLType()==='jsonb' && typeof col.default==='object' && !('queryChunks' in col.default) ? literal(JSON.stringify(col.default)) : defaultSql(col.default)):''}`);
      for (const unique of config.uniqueConstraints) columns.push(`constraint ${quote(unique.name!)} unique (${unique.columns.map(col=>quote(col.name)).join(',')})`);
      for (const fk of config.foreignKeys) { const ref = fk.reference(); columns.push(`foreign key (${ref.columns.map(col=>quote(col.name)).join(',')}) references ${quote(getTableName(ref.foreignTable))} (${ref.foreignColumns.map(col=>quote(col.name)).join(',')})`); }
      await pool.query(`create table ${quote(config.name)} (${columns.join(',')})`);
    }
    await pool.query('alter table ads_campaigns drop column report_pseudonym');
    await pool.query(readFileSync(resolve(__dirname, '../../../database/migrations/0049_campaign_report_pseudonyms.sql'), 'utf8'));
    await pool.query('ALTER TABLE adstation_direct_campaigns DROP COLUMN media_asset_id, DROP COLUMN ad_format, DROP COLUMN width, DROP COLUMN height, DROP COLUMN preset_id');
    await pool.query(readFileSync(resolve(__dirname, '../../../database/migrations/0059_adstation_direct_creatives_and_network_modes.sql'), 'utf8'));
    await pool.query(readFileSync(resolve(__dirname, '../../../database/migrations/0067_direct_deal_slots.sql'), 'utf8'));
    await pool.query(readFileSync(resolve(__dirname, '../../../database/migrations/0055_ads_serve_ratings.sql'), 'utf8'));
    await pool.query('create table program_feature_switches(key text primary key, enabled boolean not null, is_locked_off boolean not null default false)');
    await setPaidAds(true);
    // Withdrawal requests email the administrators who can approve them.
    await pool.query('create table if not exists individual_profiles(user_id uuid,full_name text,display_name text)');
    await pool.query("create table platform_roles(key text primary key,scopes text[]);create table platform_user_role_grants(user_id uuid,role_key text,scope text,state text default 'active',valid_from timestamptz default now(),expires_at timestamptz,version integer default 1)");
    const clients = await Promise.all([pool.connect(),pool.connect(),pool.connect()]);
    try { const ids = await Promise.all(clients.map(client=>client.query('select pg_backend_pid() id'))); expect(new Set(ids.map(result=>result.rows[0].id)).size).toBe(3); } finally { clients.forEach(client=>client.release()); }
  }, 30000);
  /** Gives exactly these accounts the Withdrawal approvals permission. */
  async function clearanceFor(ids: string[]) {
    await pool.query("insert into platform_roles values('super_admin','{auth,auth_finance}') on conflict do nothing"); await pool.query('delete from platform_user_role_grants');
    for (const id of new Set(ids)) await pool.query("insert into platform_user_role_grants(user_id,role_key,scope) values($1,'super_admin','auth_finance')", [id]);
    // From migration 0052. This database is built from the table definitions only.
    await pool.query("create or replace function advertiser_recognition_metadata(value text) returns jsonb language plpgsql immutable as $$ begin return value::jsonb; exception when invalid_text_representation then return null; end $$");
    return new AdClearanceService(db);
  }
  beforeEach(async () => {
    // No plan is on sale yet, so the payment tests put the Chat plans on sale themselves.
    for (const plan of APP_PLANS.chat) plan.available = true;
    await pool.query('truncate ads_settlement_batches,billing_provider_events,billing_saved_cards,billing_transactions,billing_wallets,billing_exchange_rates,refresh_tokens,ads_campaign_escrows,ads_campaigns,users,apps cascade');
    owner=randomUUID();rateId=randomUUID();
    await pool.query('insert into users(id,email,status,is_email_verified) values($1,$2,$3,true)',[owner,'owner@example.test','ACTIVE']);
    await pool.query("insert into billing_exchange_rates(id,usd_to_ngn,source) values($1,100,'exchangerate_api')",[rateId]);
  });
  afterAll(async () => { await pool?.end(); });
  test('PLAN0096 matched Android iOS and desktop delivery traverses real HTTP and Billing reservation', async () => {
    const prior = { ...process.env };
    const key = 'plan0096-isolated-authority';
    // House ads read this switch. No reward program is part of this test.
    await pool.query("insert into program_feature_switches(key, enabled) values('house_cfig_earning', false) on conflict (key) do update set enabled = false");
    // Text ads open only on a local database (PLAN-0230), and Ads must hear from Billing that they are open there too.
    Object.assign(process.env, { INTERNAL_ECOSYSTEM_KEY:key, ADS_PUBLISHER_TEXT_DELIVERY_ENABLED:'true', DATABASE_URL:'postgresql://localhost/plan0096',
      ADS_IMPRESSION_SIGNING_KEY:'plan0096-local-impression-secret-32-bytes', ADS_EVIDENCE_HASH_SECRET:'plan0096-local-evidence-secret-32-bytes' });
    const f = await settlementFixture();
    await pool.query("update ads_campaigns set target_devices='[\"desktop\",\"mobile\"]',cost_per_click_usd_cents=10,cost_per_impression_usd_cents=50 where id=$1",[f.campaign.id]);
    await pool.query("update ads_creatives set ad_format='card',ad_type='text' where id=$1",[f.creative.id]);
    await pool.query('update ads_promoters set trust_score=90 where id=$1',[f.promoter.id]);
    const [site] = await db.insert(schema.adsPromoterWebsites).values({promoterId:f.promoter.id,url:'https://mobile.example.test',domain:'mobile.example.test',verificationToken:randomUUID(),verificationMethod:'dns_txt',verificationStatus:'verified',verificationExpiresAt:new Date(Date.now()+86400000),policyStatus:'approved',trustScore:90}).returning();
    const [slot] = await db.insert(schema.adstationSlots).values({websiteId:site.id,promoterId:f.promoter.id,name:'Mobile integration',slotTagId:'cf-slot-plan0096-mobile',slotType:'network',format:'banner',lifecycleStatus:'active',installationStatus:'verified',allowedAdTypes:'["text"]',isActive:true}).returning();
    @Module({controllers:[AdOpportunityController],providers:[
      {provide:AdOpportunityService,useValue:new AdOpportunityService(db)},
    ]}) class MobileDeliveryFixture {}
    const app = await NestFactory.create(MobileDeliveryFixture,{logger:false});
    app.setGlobalPrefix('api/v1'); app.useGlobalPipes(new ValidationPipe({transform:true,whitelist:true}));
    let deliveryApp: Awaited<ReturnType<typeof NestFactory.create>> | undefined;
    try {
      await app.listen(0,'127.0.0.1'); const origin = await app.getUrl(); process.env.BILLING_API_URL=origin;
      const client = new OpportunityClient(new ConfigService({BILLING_API_URL:origin,INTERNAL_ECOSYSTEM_KEY:key}));
      const delivery = new DeliveryService(db,new ImpressionTokenService(),new AuctionEngineService(),new FraudRulesService(),client,new EvidenceService(db,client));
      @Module({controllers:[DeliveryController],providers:[{provide:DeliveryService,useValue:delivery}]}) class AdsDeliveryFixture {}
      deliveryApp = await NestFactory.create(AdsDeliveryFixture,{logger:false});
      deliveryApp.setGlobalPrefix('api/v1');
      await deliveryApp.listen(0,'127.0.0.1'); const deliveryOrigin = await deliveryApp.getUrl();
      const ledgerBefore = (await pool.query('select count(*)::int n from billing_transactions')).rows[0].n;
      const agents = [
        'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36',
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0 Safari/537.36',
      ];
      const traces: any[] = [];
      for (const agent of agents) {
        const response = await fetch(deliveryOrigin+'/api/v1/delivery/ad/'+slot.slotTagId+'?domain=mobile.example.test',{headers:{'user-agent':agent,origin:'https://mobile.example.test'}});
        const result: any = await response.json();
        expect({status:response.status,body:result}).toMatchObject({status:200});
        expect(result).toMatchObject({status:'success',data:{isHouseAd:false,adType:'text',width:970,height:250,siteName:expect.stringMatching(/\./),impToken:expect.stringMatching(/^imp_/)}});
        const record = (await pool.query('select request_id from ads_serves where slot_id=$1 order by served_at desc limit 1',[slot.id])).rows[0];
        const trace = await new AdsOperationsService(db).getAuctionDecision(record.request_id);
        expect(trace?.inventoryClass).toBe('paid'); expect(trace?.eligibleGroupCount).toBe(1);
        expect(trace?.pricingBreakdown?.reservationState).toBe('ISSUED');
        traces.push(trace);
      }
      expect((await pool.query('select count(*)::int n from ads_serves where slot_id=$1',[slot.id])).rows[0].n).toBe(3);
      expect((await pool.query('select count(*)::int n from billing_transactions')).rows[0].n).toBe(ledgerBefore);
      const fs = require('fs'); const path = require('path');
      fs.writeFileSync(path.resolve(__dirname,'../../../../docs/reviews/plan-0096/integration-contract.json'),JSON.stringify(traces.map(trace=>({inventoryClass:trace.inventoryClass,evaluatedCandidates:trace.evaluatedCandidates,excludedCandidates:trace.excludedCandidates})),null,2));
      await db.insert(schema.adsHouseCreatives).values({title:'House fixture',headline:'House fixture',bodyText:'Local test',adType:'text',format:'banner'});
      const reservationsBefore = (await pool.query('select count(*)::int n from ads_opportunity_reservations')).rows[0].n;
      for (const [statement,reason] of [
        ["update ads_campaigns set target_devices='[\"desktop\"]' where id=$1",'DEVICE_MISMATCH'],
        ["update ads_campaigns set target_devices='[\"mobile\"]',cost_per_click_usd_cents=1 where id=$1",'BELOW_MODEL_BID_FLOOR'],
        ["update ads_campaigns set target_devices='{' where id=$1",'INVALID_TARGETING'],
        // PLAN-0230: a text ad takes the slot's size, so only a slot without a usable size turns it away.
        ["update adstation_slots set allowed_preset_ids='[\"unknown\"]' where website_id in (select website_id from adstation_slots) and $1::uuid is not null",'CREATIVE_SIZE_POLICY_MISMATCH'],
      ]) {
        await pool.query("update ads_campaigns set target_devices='[\"mobile\"]',cost_per_click_usd_cents=10 where id=$1",[f.campaign.id]);
        await pool.query(statement,[f.campaign.id]);
        const response = await fetch(deliveryOrigin+'/api/v1/delivery/ad/'+slot.slotTagId+'?domain=mobile.example.test',{headers:{'user-agent':agents[0],origin:'https://mobile.example.test'}});
        const result: any = await response.json();
        expect({status:response.status,result}).toMatchObject({status:200,result:{data:{isHouseAd:true}}});
        const payload = JSON.parse(Buffer.from(result.data.impToken.slice(4).split('.')[0],'base64url').toString());
        const [record] = (await pool.query('select request_id from ads_serves where id=$1',[payload.servedId])).rows;
        const trace = await new AdsOperationsService(db).getAuctionDecision(record.request_id);
        expect(trace?.excludedCandidates).toEqual(expect.arrayContaining([expect.objectContaining({reasonCode:reason,campaignId:f.campaign.id,creativeId:f.creative.id})]));
        expect(trace?.billingPriceNanos).toBe('0');
        fs.writeFileSync(path.resolve(__dirname,'../../../../docs/reviews/plan-0096/fallback-contract.json'),JSON.stringify({evaluatedCandidates:trace?.evaluatedCandidates,excludedCandidates:trace?.excludedCandidates},null,2));
      }
      // PLAN-0230: a fitting text ad is never sold into a slot with no saved choice, or while text ads are switched off.
      const picture = await db.insert(schema.adsHouseCreatives).values({title:'House picture',headline:'House picture',bodyText:'Local test',adType:'image',imageUrl:'https://media.example.test/house.png',format:'banner'}).returning();
      await pool.query("update ads_campaigns set target_devices='[\"mobile\"]',cost_per_click_usd_cents=10 where id=$1",[f.campaign.id]);
      await pool.query("update ads_creatives set ad_format='banner' where campaign_id=$1",[f.campaign.id]);
      for (const [choice,open] of [[null,'true'],['["image","text"]','false']] as const) {
        await pool.query('update adstation_slots set allowed_ad_types=$2,allowed_preset_ids=null where id=$1',[slot.id,choice]);
        process.env.ADS_PUBLISHER_TEXT_DELIVERY_ENABLED = open;
        const response = await fetch(deliveryOrigin+'/api/v1/delivery/ad/'+slot.slotTagId+'?domain=mobile.example.test',{headers:{'user-agent':agents[0],origin:'https://mobile.example.test'}});
        expect(await response.json()).toMatchObject({data:{isHouseAd:true,adType:'image',headline:picture[0].headline}});
      }
      expect((await pool.query('select count(*)::int n from ads_opportunity_reservations')).rows[0].n).toBe(reservationsBefore);
      expect((await pool.query('select count(*)::int n from billing_transactions')).rows[0].n).toBe(ledgerBefore);
    } finally { await deliveryApp?.close(); await app.close(); process.env=prior; }
  },30000);
  test('PLAN0092 Billing expiry compares interaction events using the PostgreSQL enum', async () => {
    await expect(pool.query("select type = case when true then 'click' else 'viewable_impression' end from ads_interactions limit 1"))
      .rejects.toMatchObject({ code: '42883' });
    const service = new AdOpportunityService(db);
    await expect(db.transaction((tx: typeof db) => (service as any).expire(tx, randomUUID()))).resolves.toBeUndefined();
  });
  test.each([
    ['PLAN0092', 'cpc', 'network'], ['PLAN0092', 'cpm', 'network'],
    ['PLAN0172', 'cpc', 'direct'], ['PLAN0172', 'cpm', 'direct'],
    ['PLAN0182', 'cpc', 'hybrid'], ['PLAN0182', 'cpm', 'hybrid'],
  ] as const)('%s Billing HTTP validates, issues and settles %s Network events on %s inventory', async (_plan, model, slotType) => {
    const key = 'local-plan0092-authority-key';
    const previousEnv = { ...process.env };
    process.env.INTERNAL_ECOSYSTEM_KEY = key;
    await setPaidAds(false);
    @Module({controllers:[AdOpportunityController],providers:[{provide:AdOpportunityService,useValue:new AdOpportunityService(db)}]})
    class BillingHandoffFixture {}
    const app = await NestFactory.create(BillingHandoffFixture, {logger:false});
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(new ValidationPipe({transform:true,whitelist:true}));
    try {
      await app.listen(0,'127.0.0.1');
      const origin = await app.getUrl();
      const base = `${origin}/api/v1/ecosystem/ad-opportunities`;
      const id = randomUUID();
      const request = (body: object, internalKey?: string) => fetch(`${base}/reserve`, {
        method:'POST',headers:{'Content-Type':'application/json',...(internalKey?{'x-internal-key':internalKey}:{})},body:JSON.stringify(body),signal:AbortSignal.timeout(5000),
      });
      const body = {serveBefore:new Date(Date.now()+5000).toISOString(),opportunityId:id,campaignId:randomUUID(),creativeId:randomUUID(),submissionId:randomUUID(),contentRevision:1,promoterId:randomUUID(),websiteId:randomUUID(),slotId:randomUUID(),policyVersion:'fixture',priceNanos:'1000',clearingPriceMicros:1,visitorKey:'a'.repeat(64),ipHash:'a'.repeat(16),decision:{}};
      expect((await request(body)).status).toBe(401);
      expect((await request({...body, opportunityId:'invalid'},key)).status).toBe(400);
      const refused = await request(body,key);
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({code:'PAID_ADS_OFF'});
      const status = (internalKey?: string) => fetch(`${base}/status`,{headers:internalKey?{'x-internal-key':internalKey}:{},signal:AbortSignal.timeout(5000)});
      expect((await status()).status).toBe(401);
      expect((await (await status(key)).json() as any).data).toMatchObject({ready:false,reasonCodes:expect.arrayContaining(['PAID_ADS_OFF']),rulesVersion:'auction-v1'});
      await setPaidAds(true);
      const mismatch = await request(body,key);
      expect(mismatch.status).toBe(409);
      expect(await mismatch.json()).toMatchObject({code:'AUCTION_RULES_MISMATCH'});
      expect((await pool.query('select count(*)::int n from ads_opportunity_reservations where opportunity_id=$1',[id])).rows[0].n).toBe(0);
      expect((await fetch(`${base}/${id}`,{headers:{'x-internal-key':key},signal:AbortSignal.timeout(5000)})).status).toBe(404);
      const f = await settlementFixture(undefined, model);
      const [reservation] = await db.insert(schema.adsOpportunityReservations).values({
        opportunityId:id,campaignId:f.campaign.id,expiresAt:new Date(Date.now()+5000),
      }).returning();
      const read = await fetch(`${base}/${reservation.id}`,{headers:{'x-internal-key':key},signal:AbortSignal.timeout(5000)});
      expect(read.status).toBe(200);
      expect((await read.json() as any).data).toMatchObject({authorityVersion:'opportunity-v1',reservationId:reservation.id,opportunityId:id,state:'HELD'});

      Object.assign(process.env, {
        ADS_EVIDENCE_HASH_SECRET:'plan0092-local-evidence-secret-32-bytes',
      });
      await pool.query('update ads_campaigns set cost_per_click_usd_cents=100,cost_per_impression_usd_cents=50 where id=$1',[f.campaign.id]);
      await pool.query("update ads_creatives set ad_format='banner',ad_type='image',image_url='https://billing.example.test/banner.png' where id=$1",[f.creative.id]);
      const [site] = await db.insert(schema.adsPromoterWebsites).values({promoterId:f.promoter.id,url:'https://billing.example.test',domain:'billing.example.test',verificationToken:randomUUID(),verificationMethod:'dns_txt',verificationStatus:'verified',verificationExpiresAt:new Date(Date.now()-86400000),policyStatus:'approved'}).returning();
      const [slot] = await db.insert(schema.adstationSlots).values({websiteId:site.id,promoterId:f.promoter.id,name:'Billing fixture',slotTagId:'cf-slot-plan0092-billing',slotType,format:'banner',lifecycleStatus:'active',installationStatus:'verified',allowedAdTypes:'["text"]',isActive:true,
        ...(slotType !== 'network' ? { manualReviewStatus: 'approved', approvedRevision: 1, policyRevision: 1, slotDeliveryPreference: 'full' } : {}),
      }).returning();
      if (slotType !== 'network') await db.insert(schema.adstationSlots).values({
        websiteId: site.id, promoterId: f.promoter.id, name: 'Installed Network slot', slotTagId: 'cf-slot-plan0172-network-sibling',
        slotType: 'network', lifecycleStatus: 'active', installationStatus: 'verified', isActive: true,
      });
      const opportunityId=randomUUID(), clearingPriceMicros=reservePriceMicrosForModel(model);
      const priceNanos=eventPriceNanos(model,clearingPriceMicros).toString();
      const decision={requestId:opportunityId,winnerCampaignId:f.campaign.id,winnerCreativeId:f.creative.id,clearingPriceMicros,billingPriceNanos:priceNanos,policyVersion:'auction-v1',bidderGroupingMode:'advertiser',tieSeed:'fixture',candidateCount:1,eligibleGroupCount:1,evaluatedCandidates:[],excludedCandidates:[]};
      process.env.ADS_IMPRESSION_SIGNING_KEY = 'plan0103-local-impression-signing-key';
      const visitorIp = '192.0.2.10';
      const tokens = new ImpressionTokenService();
      const paid={...body,ipHash:tokens.hashIp(visitorIp),serveBefore:new Date(Date.now()+9000).toISOString(),opportunityId,campaignId:f.campaign.id,creativeId:f.creative.id,submissionId:f.campaign.currentSubmissionId,contentRevision:f.campaign.contentRevision,promoterId:f.promoter.id,websiteId:site.id,slotId:slot.id,policyVersion:decision.policyVersion,priceNanos,clearingPriceMicros,decision};
      const client = new OpportunityClient(new ConfigService({ BILLING_API_URL:origin, INTERNAL_ECOSYSTEM_KEY:key }));
      const ledgerBefore=(await pool.query('select count(*)::int n from billing_transactions')).rows[0].n;
      if (slotType !== 'network') {
        await pool.query("update adstation_slots set slot_delivery_preference='off' where id=$1", [slot.id]);
        await expect(client.reserve(paid)).rejects.toMatchObject({ reasonCode: 'BILLING_SUPPLY_INELIGIBLE' });
        await pool.query("update adstation_slots set slot_delivery_preference='full' where id=$1", [slot.id]);
      }
      await pool.query("update users set status='SUSPENDED' where id=$1",[f.publisher]);
      await expect(client.reserve(paid)).rejects.toMatchObject({reasonCode:'BILLING_ACCOUNT_INELIGIBLE'} satisfies Partial<OpportunityConflictError>);
      expect((await pool.query('select count(*)::int n from ads_opportunity_reservations where opportunity_id=$1',[opportunityId])).rows[0].n).toBe(0);
      await pool.query("update users set status='ACTIVE' where id=$1",[f.publisher]);
      await pool.query("update ads_creatives set ad_format='card' where id=$1",[f.creative.id]);
      await expect(client.reserve(paid)).rejects.toMatchObject({reasonCode:'BILLING_CREATIVE_FORMAT_MISMATCH'});
      await pool.query("update ads_creatives set ad_format='banner', review_status='pending' where id=$1",[f.creative.id]);
      await expect(client.reserve(paid)).rejects.toMatchObject({reasonCode:'BILLING_CREATIVE_NOT_APPROVED'});
      await pool.query("update ads_creatives set review_status='approved' where id=$1",[f.creative.id]);
      await expect(client.reserve({...paid,creativeId:randomUUID(),decision:{...decision,winnerCreativeId:'different'}})).rejects.toMatchObject({reasonCode:'BILLING_DECISION_BINDING_MISMATCH'});
      const missingCreativeId = randomUUID();
      await expect(client.reserve({...paid,creativeId:missingCreativeId,decision:{...decision,winnerCreativeId:missingCreativeId}})).rejects.toMatchObject({reasonCode:'BILLING_CREATIVE_NOT_FOUND'});
      await pool.query("update ads_creatives set status='paused' where id=$1",[f.creative.id]);
      await expect(client.reserve(paid)).rejects.toMatchObject({reasonCode:'BILLING_CREATIVE_INACTIVE'});
      await pool.query("update ads_creatives set status='active' where id=$1",[f.creative.id]);
      await pool.query('update ads_creative_stacks set archived=true where id=$1',[f.creative.adStackId]);
      await expect(client.reserve(paid)).rejects.toMatchObject({reasonCode:'BILLING_CREATIVE_STACK_ARCHIVED'});
      await pool.query('update ads_creative_stacks set archived=false where id=$1',[f.creative.adStackId]);
      process.env.CREATIVE_VIDEO_AUTHORING_ENABLED='false';
      await pool.query("update ads_creatives set ad_type='video' where id=$1",[f.creative.id]);
      await expect(client.reserve(paid)).rejects.toMatchObject({reasonCode:'BILLING_CREATIVE_VIDEO_DISABLED'});
      await pool.query("update ads_creatives set ad_type='image' where id=$1",[f.creative.id]);
      for (const [stored, reasonCode] of [['[]','BILLING_CREATIVE_TYPE_NOT_ALLOWED'],['["text"]','BILLING_CREATIVE_TYPE_NOT_ALLOWED'],['{','BILLING_CREATIVE_SLOT_TYPES_INVALID'],['["IMAGE"]','BILLING_CREATIVE_SLOT_TYPES_INVALID']]) {
        await pool.query('update adstation_slots set allowed_ad_types=$1 where id=$2',[stored,slot.id]);
        await expect(client.reserve(paid)).rejects.toMatchObject({reasonCode});
      }
      await pool.query('update adstation_slots set allowed_ad_types=null where id=$1',[slot.id]);
      expect((await pool.query('select count(*)::int n from ads_opportunity_reservations where opportunity_id=$1',[opportunityId])).rows[0].n).toBe(0);
      expect((await pool.query('select count(*)::int n from billing_transactions')).rows[0].n).toBe(ledgerBefore);
      paid.serveBefore=new Date(Date.now()+9000).toISOString();
      const imageUrl = 'https://billing.example.test/rectangle.webp';
      const [asset] = await db.insert(schema.adsMediaAssets).values({
        ownerId: f.campaign.advertiserId, storageKey: randomUUID(), cdnUrl: imageUrl,
        width: 336, height: 280, bytes: 80_000, mimeType: 'image/webp', sha256: 'a'.repeat(64), status: 'ready',
      }).returning();
      await pool.query("update ads_creatives set ad_format='card', media_asset_id=$1, image_url=$2 where id=$3",[asset.id,imageUrl,f.creative.id]);
      await pool.query("update adstation_slots set format='general', allowed_preset_ids=$1 where id=$2",['["large_square"]',slot.id]);
      const general = {...paid, selectedImageUrl:imageUrl};
      await expect(client.reserve(general)).rejects.toMatchObject({reasonCode:'BILLING_RENDITION_INVALID'});
      await pool.query('update adstation_slots set allowed_preset_ids=$1 where id=$2',['["medium_rectangle"]',slot.id]);
      await expect(client.reserve({...general, selectedImageUrl:'https://billing.example.test/substituted.webp'})).rejects.toMatchObject({reasonCode:'BILLING_RENDITION_INVALID'});
      Object.assign(paid, general, {serveBefore:new Date(Date.now()+9000).toISOString()});
      const first=await request(paid,key);
      expect(first.status).toBe(201);
      await first.arrayBuffer(); // Model a lost acknowledgement and replay the same binding.
      const repeated=await request(paid,key);
      expect(repeated.status).toBe(201);
      const held=(await repeated.json() as any).data;
      expect(held).toMatchObject({authorityVersion:'opportunity-v1',opportunityId,state:'HELD'});
      await expect(client.reserve({...paid, visitorKey:'b'.repeat(64)})).rejects.toMatchObject({reasonCode:'BILLING_IDENTITY_CONFLICT'});
      const issue=()=>fetch(`${base}/${held.reservationId}/issue`,{method:'POST',headers:{'Content-Type':'application/json','x-internal-key':key},body:JSON.stringify({bindingFingerprint:held.bindingFingerprint}),signal:AbortSignal.timeout(5000)});
      const issued=await issue();
      expect(issued.status).toBe(201);
      const result=(await issued.json() as any).data;
      expect(result.receipt.state).toBe('ISSUED');
      const replay=await issue();
      expect(replay.status).toBe(201);
      expect((await replay.json() as any).data.serveId).toBe(result.serveId);
      expect((await pool.query('select count(*)::int n from ads_opportunity_reservations where opportunity_id=$1',[opportunityId])).rows[0].n).toBe(1);
      expect((await pool.query('select count(*)::int n from ads_serves where request_id=$1',[opportunityId])).rows[0].n).toBe(1);
      const trace = await new AdsOperationsService(db).getAuctionDecision(opportunityId);
      expect(trace?.billingPriceNanos).toBe(priceNanos);
      expect(trace?.pricingBreakdown).toMatchObject({
        billingUnit:model === 'cpc' ? 'eligible click' : 'eligible viewable impression',reservedNanos:priceNanos,reservationState:'ISSUED',
        clearingBasis:'single_group_reserve',pctrBasisPoints:'150',claimId:null,settledDebitCents:null,publisherEarningsCents:null,
      });
      process.env.ADS_TRAFFIC_ASSESSMENT_POLICY_VERSION = 'plan0103-local-assessment';
      const evidence = new EvidenceService(db, client);
      const delivery = new DeliveryService(db, tokens, new AuctionEngineService(), new FraudRulesService(), client, evidence);
      const token = tokens.generateToken({ servedId: result.serveId, placementId: HOUSE_PLACEMENT_UUID,
        campaignId: f.campaign.id, creativeId: f.creative.id, promoterId: f.promoter.id, ipHash: paid.ipHash });
      const settle = (requestId = randomUUID(), cutoff = new Date()) => f.svc.settle(f.campaign.id, requestId, cutoff);
      expect((await settle()).billedUsdCents).toBe(0);
      expect(await delivery.logInteraction({ impToken: token, type: 'click',
        userAgent: 'Mozilla/5.0 Chrome/130' })).toBeUndefined();
      await new Promise(resolve => setTimeout(resolve, 350));
      const event = await delivery.logInteraction({ impToken: token, type: model === 'cpc' ? 'click' : 'viewable_impression',
        userAgent: 'Mozilla/5.0 Chrome/130', clientIp: visitorIp, visibleRatio: 0.8, durationSeconds: 2 });
      if (!event) throw new Error('Signed pricing event was not recorded');
      expect(event).toMatchObject({isValid:true,verificationVersion:2,financialEligibility:'pending'});
      const worker = new AdOpportunityWorker(db, new AdOpportunityService(db), f.svc, new CampaignEscrowService(db));
      const workerWarning = jest.spyOn((worker as any).logger, 'warn');
      await worker.tick();
      expect(workerWarning).not.toHaveBeenCalled();
      await client.claim(held.reservationId, event.id);
      expect((await settle()).billedUsdCents).toBe(0);
      const actor = randomUUID();
      await pool.query("insert into users(id,email,status) values($1,'assessment@example.test','ACTIVE')",[actor]);
      const assessment = { requestId: randomUUID(), outcome: 'eligible' as const,
        policyVersion: process.env.ADS_TRAFFIC_ASSESSMENT_POLICY_VERSION, reasonCodes: ['VERIFIED_EVENT'] };
      await expect(evidence.assess(event.id, owner, assessment)).rejects.toThrow('Owners cannot assess');
      await evidence.assess(event.id, actor, assessment);
      await pool.query("update adstation_slots set is_active=false where id=$1",[slot.id]);
      expect((await settle()).billedUsdCents).toBe(0);
      await pool.query("update adstation_slots set is_active=true where id=$1",[slot.id]);
      if (model === 'cpc') {
        await pool.query("update ads_campaigns set status='paused' where id=$1",[f.campaign.id]);
        await pool.query("update ads_campaign_escrows set release_pending=true where campaign_id=$1",[f.campaign.id]);
      }
      const requestId = randomUUID(), cutoff = new Date();
      const settleTarget = (eventId: string) => f.svc.settle(f.campaign.id, requestId, cutoff, eventId);
      await expect(f.svc.settle(f.campaign.id, randomUUID(), cutoff, randomUUID())).rejects.toThrow('not ready to settle');
      const receipts = await Promise.all([settleTarget(event.id), settleTarget(event.id)]);
      await expect(settleTarget(randomUUID())).rejects.toThrow('Settlement request is bound');
      const cents = model === 'cpc' ? 10 : 0;
      expect(receipts.map(receipt => receipt.billedUsdCents)).toEqual([cents, cents]);
      expect(receipts.filter(receipt => receipt.replayed)).toHaveLength(1);
      expect((await pool.query('select settled_at from ads_opportunity_reservations where id=$1',[held.reservationId])).rows[0].settled_at).toBeInstanceOf(Date);
      expect((await pool.query("select amount_usd_cents,status from billing_transactions where type in ('ads_spend','ads_earning') order by type::text")).rows)
        .toEqual(model === 'cpc' ? [{amount_usd_cents:5,status:'pending'},{amount_usd_cents:10,status:'completed'}] : []);
      expect((await pool.query('select carry_nanos from ads_settlement_carries')).rows[0].carry_nanos)
        .toBe(model === 'cpm' ? priceNanos : '0');
      expect((await pool.query('select count(*)::int n from ads_settlement_claims where serve_id=$1',[result.serveId])).rows[0].n).toBe(1);
      const settledTrace = await new AdsOperationsService(db).getAuctionDecision(opportunityId);
      expect(settledTrace?.pricingBreakdown).toMatchObject({
        claimId: expect.any(String), claimPriceNanos: priceNanos, batchStatus: 'completed',
        settledDebitCents: model === 'cpc' ? '10' : null,
        publisherEarningsCents: model === 'cpc' ? '5' : null,
      });
      expect((await settle()).billedUsdCents).toBe(0);
    } finally {
      await app.close();
      process.env = previousEnv;
    }
  }, 30_000);
  test('PLAN0079 owner-scoped embed readiness HTTP is non-writing and refuses foreign or missing profiles',async()=>{
    const [promoter]=await db.insert(schema.adsPromoters).values({userId:owner,type:'WEBSITE'}).returning();
    const [website]=await db.insert(schema.adsPromoterWebsites).values({promoterId:promoter.id,url:'https://example.test',domain:'example.test',verificationToken:randomUUID(),verificationMethod:'dns_txt',verificationStatus:'verified',verificationExpiresAt:new Date(Date.now()+86400000),policyStatus:'testing'}).returning();
    const [slot]=await db.insert(schema.adstationSlots).values({websiteId:website.id,promoterId:promoter.id,name:'Diagnostic slot',slotTagId:'cf-slot-diagnostic',slotType:'network',format:'banner',lifecycleStatus:'testing',isActive:true}).returning();
    const other=randomUUID(),missingProfile=randomUUID();
    await pool.query("insert into users(id,email,status) values($1,'other@example.test','ACTIVE'),($2,'missing@example.test','ACTIVE')",[other,missingProfile]);
    await db.insert(schema.adsPromoters).values({userId:other,type:'WEBSITE'});
    const service=new AdstationService(db),promoters=new PromotersService(db);
    @Module({controllers:[AdstationController,PublisherInventoryController],providers:[{provide:PublisherSlotsService,useValue:new PublisherSlotsService(db)},{provide:AdstationService,useValue:service},{provide:PromotersService,useValue:promoters},{provide:SetupChecksService,useValue:{}}]})class LocalDiagnosticModule{}
    const jwt=new JwtService({secret:'plan0079-local-http-only-key'}),grants={rolesFor:()=>[]} as unknown as AdsStaffGrants;
    const app=await NestFactory.create(LocalDiagnosticModule,{logger:false});app.setGlobalPrefix('api/v1');app.useGlobalPipes(new ValidationPipe({transform:true,whitelist:true}));app.useGlobalGuards(new AdsAccessGuard(jwt,new Reflector(),db,grants));await app.listen(0,'127.0.0.1');
    const get=async(actor:string|undefined,id=slot.id,namespace='adstation')=>{const res=await fetch((await app.getUrl())+'/api/v1/'+namespace+'/slots/'+id+'/embed',{headers:actor?{Authorization:'Bearer '+jwt.sign({sub:actor,email:'fixture@example.test',type:'access'},{expiresIn:'2m'})}:{},signal:AbortSignal.timeout(10000)});return {status:res.status,body:await res.json() as any};};
    const counts=async()=>{const result:any={};for(const table of ['ads_promoters','ads_serves','ads_interactions','billing_wallets','billing_transactions'])result[table]=(await pool.query('select count(*)::int n from '+table)).rows[0].n;return result;};
    try{const before=await counts();expect((await get(undefined)).status).toBe(401);expect((await get(other)).status).toBe(404);expect((await get(missingProfile)).status).toBe(404);expect((await get(owner,randomUUID())).status).toBe(404);expect((await get(owner,'not-a-uuid')).status).toBe(400);const response=await get(owner);expect(response.status).toBe(200);const canonical=await get(owner,slot.id,'publisher');expect(canonical.status).toBe(200);expect(canonical.body.data.slotSnippet).toBe(response.body.data.slotSnippet);expect((await get(other,slot.id,'publisher')).status).toBe(404);expect((await get(undefined,slot.id,'publisher')).status).toBe(401);expect(response.body.data.slotSnippet).toContain('data-cf-consent="unknown"');expect(response.body.data.slotSnippet).not.toContain('<script');expect(response.body.data.sdkSnippet).toContain('/api/v1/delivery/embed.js');expect(response.body.data.consentInstructions).toContain('genuine visitor consent');expect(response.body.data.deliveryReadiness.blockers).toContain('WEBSITE_APPROVAL_REQUIRED');expect(response.body.data.deliveryReadiness.remainingChecks).not.toContain('MEASUREMENT_CONSENT');expect(await counts()).toEqual(before);expect((await pool.query('select policy_status from ads_promoter_websites')).rows[0].policy_status).toBe('testing');expect((await pool.query('select lifecycle_status from adstation_slots')).rows[0].lifecycle_status).toBe('testing');}
    finally {
      await app.close();
    }
    const beforeSlots=await pool.query('select id, slot_tag_id from adstation_slots order by id');
    const directDeal=await service.createDirectCampaign(promoter.id,{websiteId:website.id,slotId:slot.id,clientName:'Fixture advertiser',campaignTitle:'Fixture direct campaign',destinationUrl:'https://advertiser.example.test'});
    expect(directDeal.slotId).toBe(slot.id);
    expect((await pool.query('select id, slot_tag_id from adstation_slots order by id')).rows).toEqual(beforeSlots.rows);
  });

  test('PLAN0172 requires versioned terms and an owned ready image on a live Direct slot', async () => {
    const [promoter] = await db.insert(schema.adsPromoters).values({ userId: owner, type: 'WEBSITE' }).returning();
    const [website] = await db.insert(schema.adsPromoterWebsites).values({
      promoterId: promoter.id, url: 'https://publisher.example.test', domain: 'publisher.example.test',
      verificationToken: randomUUID(), verificationMethod: 'dns_txt', verificationStatus: 'verified',
      verificationExpiresAt: new Date(Date.now() + 86400000), policyStatus: 'approved', isActive: true,
    }).returning();
    const [direct] = await db.insert(schema.adstationSlots).values([
      { websiteId: website.id, promoterId: promoter.id, name: 'Direct', slotTagId: 'cf-slot-plan0172-direct',
        slotType: 'direct', format: 'banner', lifecycleStatus: 'active', isActive: true,
        manualReviewStatus: 'approved', approvedRevision: 1, policyRevision: 1 },
      { websiteId: website.id, promoterId: promoter.id, name: 'Network', slotTagId: 'cf-slot-plan0172-network',
        slotType: 'network', format: 'banner', lifecycleStatus: 'active', installationStatus: 'verified', isActive: true },
    ]).returning();
    const [asset] = await db.insert(schema.adsMediaAssets).values({
      ownerId: owner, storageKey: 'plan0172-fixture', cdnUrl: '/api/v1/uploads/media/plan0172',
      mimeType: 'image/webp', width: 300, height: 250, bytes: 100, sha256: 'a'.repeat(64), status: 'ready',
    }).returning();
    const service = new AdstationService(db);
    const dto = { websiteId: website.id, slotId: direct.id, clientName: 'Fixture', campaignTitle: 'Direct ad',
      destinationUrl: 'https://advertiser.example.test', mediaAssetId: asset.id };
    const terms = await service.directTerms(promoter.id);
    expect(terms.acceptedAt).toBeNull();
    await expect(service.createDirectCampaign(promoter.id, dto)).rejects.toThrow('Accept the current AdStation Terms');
    const first = await service.acceptDirectTerms(promoter.id, terms.version);
    expect(first.acceptedAt).toBeInstanceOf(Date);
    await expect(service.acceptDirectTerms(promoter.id, terms.version)).resolves.toEqual(first);
    await expect(service.createDirectCampaign(promoter.id, { ...dto, mediaAssetId: randomUUID() }))
      .rejects.toThrow('ready Direct ad image');
    const deal = await service.createDirectCampaign(promoter.id, dto);
    expect(deal).toMatchObject({
      mediaAssetId: asset.id, imageUrl: asset.cdnUrl, width: 300, height: 250,
    });
    await expect(service.updateDirectCampaign(randomUUID(), deal.id, dto)).rejects.toThrow('unauthorized');
    await expect(service.updateDirectCampaign(promoter.id, deal.id, { ...dto, status: 'paused', mediaAssetId: undefined }))
      .resolves.toMatchObject({ status: 'paused' });
    await expect(service.updateDirectCampaign(promoter.id, deal.id, { ...dto, status: 'active', campaignTitle: 'Updated deal' }))
      .resolves.toMatchObject({ status: 'active', campaignTitle: 'Updated deal' });
    const event = { directCampaignId: deal.id, websiteId: website.id, slotId: direct.id, promoterId: promoter.id };
    const issued = randomUUID();
    await service.recordDirectEvent({ ...event, eventType: 'impression', idempotencyKey: `direct:${issued}:impression` });
    await service.recordDirectEvent({ ...event, eventType: 'viewable_impression', idempotencyKey: `direct:${issued}:viewable_impression`, isViewable: true, viewDurationMs: 1000 });
    await service.recordDirectEvent({ ...event, eventType: 'click', idempotencyKey: `direct:${issued}:click` });
    const from = new Date(Date.now() - 60000), to = new Date(Date.now() + 60000);
    await expect(service.websiteAnalytics(promoter.id, website.id, from, to)).resolves.toMatchObject({
      rows: [{ source: 'direct', slotId: direct.id, dealId: deal.id, views: 1, clicks: 1 }],
    });
    const [updated] = await service.getDirectCampaigns(promoter.id, website.id);
    expect(updated).toMatchObject({ deliveredImpressions: 1, deliveredClicks: 1 });
  });

  async function plan0182Site(sitePatch: Record<string, unknown> = {}) {
    const [promoter] = await db.insert(schema.adsPromoters).values({ userId: owner, type: 'WEBSITE', trustScore: 90 }).returning();
    const [website] = await db.insert(schema.adsPromoterWebsites).values({
      promoterId: promoter.id, url: 'https://publisher.example.test', domain: 'publisher.example.test',
      verificationToken: randomUUID(), verificationMethod: 'dns_txt', verificationStatus: 'verified', trustScore: 90,
      verificationExpiresAt: new Date(Date.now() + 86400000), policyStatus: 'approved', isActive: true, ...sitePatch,
    }).returning();
    await db.insert(schema.adsHouseCreatives).values({ title: 'House', headline: 'House', bodyText: 'Local', adType: 'image',
      format: 'banner', imageUrl: 'https://cdn.example.test/house.webp', targetPreset: 'medium_rectangle', width: 300, height: 250 });
    await pool.query('create table if not exists program_feature_switches(key text primary key, enabled boolean not null)');
    await pool.query("insert into program_feature_switches(key, enabled) values('house_cfig_earning', false) on conflict (key) do update set enabled = false");
    const service = new AdstationService(db);
    const delivery = new DeliveryService(db, new ImpressionTokenService(), new AuctionEngineService(), new FraudRulesService(),
      undefined, new EvidenceService(db, {} as any), service);
    const addSlot = async (name: string, patch: Record<string, unknown>) => (await db.insert(schema.adstationSlots).values({
      websiteId: website.id, promoterId: promoter.id, name, slotTagId: 'cf-slot-plan0182-' + name, format: 'general',
      lifecycleStatus: 'active', installationStatus: 'verified', isActive: true, ...patch,
    }).returning())[0];
    const readSlot = async (id: string) => (await db.select().from(schema.adstationSlots).where(eq(schema.adstationSlots.id, id)))[0];
    const visit = (slot: { slotTagId: string }) => delivery.getAdForPlacement(slot.slotTagId, '203.0.113.9',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0 Safari/537.36', 'publisher.example.test',
      undefined, undefined, undefined, { containerWidth: 320 }) as Promise<any>;
    const addDeal = async (slotId: string | null, patch: Record<string, unknown> = {}, size = { width: 300, height: 250 }) => {
      const [asset] = await db.insert(schema.adsMediaAssets).values({
        ownerId: owner, storageKey: 'plan0182-' + randomUUID(), cdnUrl: 'https://cdn.example.test/sponsor.webp',
        mimeType: 'image/webp', ...size, bytes: 2000, sha256: randomUUID().replace(/-/g, '').repeat(2), status: 'ready',
      }).returning();
      return (await db.insert(schema.adstationDirectCampaigns).values({
        promoterId: promoter.id, websiteId: website.id, slotId, clientName: 'Sponsor', campaignTitle: 'Sponsor ad',
        destinationUrl: 'https://sponsor.example.test', mediaAssetId: asset.id, imageUrl: asset.cdnUrl, status: 'active', ...patch,
      }).returning())[0];
    };
    return { promoter, website, service, delivery, addSlot, readSlot, visit, addDeal };
  }
  const plan0182Env = { ADS_IMPRESSION_SIGNING_KEY: 'plan0182-local-impression-secret-32-bytes', ADS_EVIDENCE_HASH_SECRET: 'plan0182-local-evidence-secret-32-bytes' };
  const approvedDirect = { slotType: 'direct', manualReviewStatus: 'approved', approvedRevision: 1, policyRevision: 1, installationStatus: 'unchecked' };

  test('PLAN0182 a new Direct slot can prove its installation from a Network-side serve', async () => {
    const prior = { ...process.env }; Object.assign(process.env, plan0182Env);
    try {
      const f = await plan0182Site();
      const network = await f.addSlot('network', { slotType: 'network' });
      expect(await f.visit(network)).toMatchObject({ isHouseAd: true });
      const direct = await f.addSlot('direct', approvedDirect);
      expect(await f.visit(direct)).toMatchObject({ isHouseAd: true });
      const [serve] = (await pool.query('select id, promoter_id from ads_serves where slot_id=$1', [direct.id])).rows;
      await db.insert(schema.adsInteractions).values({ type: 'render', slotId: direct.id, serveId: serve.id, promoterId: serve.promoter_id });
      expect(await f.service.checkSlotInstallation(f.promoter.id, direct.id)).toMatchObject({ isInstalled: true, installationStatus: 'verified', lifecycleStatus: 'active' });
    } finally { process.env = prior; }
  }, 30000);

  test('PLAN0182 a shown sponsor ad proves installation and a quiet check never takes the slot offline', async () => {
    const prior = { ...process.env }; Object.assign(process.env, plan0182Env);
    try {
      const f = await plan0182Site();
      await f.addSlot('network', { slotType: 'network' });
      const direct = await f.addSlot('direct', approvedDirect);
      expect(await f.service.checkSlotInstallation(f.promoter.id, direct.id)).toMatchObject({ isInstalled: false, installationStatus: 'missing', lifecycleStatus: 'active' });
      await f.addDeal(direct.id);
      const ad = await f.visit(direct);
      expect(ad.impToken).toMatch(/^direct_/);
      await f.delivery.logInteraction({ impToken: ad.impToken, type: 'impression', clientIp: '203.0.113.9', userAgent: browser } as any);
      expect(await f.service.checkSlotInstallation(f.promoter.id, direct.id)).toMatchObject({ isInstalled: true, installationStatus: 'verified', lifecycleStatus: 'active' });
      expect((await pool.query('select count(*)::int n from ads_serves')).rows[0].n).toBe(0);
    } finally { process.env = prior; }
  }, 30000);

  test('PLAN0182 owner-reported events are not installation evidence', async () => {
    const f = await plan0182Site();
    const direct = await f.addSlot('direct', approvedDirect);
    const deal = await f.addDeal(direct.id);
    await f.service.recordDirectEvent({ promoterId: f.promoter.id, directCampaignId: deal.id, websiteId: f.website.id,
      slotId: direct.id, eventType: 'impression', idempotencyKey: 'owner-claimed' });
    expect(await f.service.checkSlotInstallation(f.promoter.id, direct.id)).toMatchObject({ isInstalled: false, installationStatus: 'missing' });
  });

  test('PLAN0182 one slot shows sponsor and Network ads without a new code or staff review', async () => {
    const prior = { ...process.env }; Object.assign(process.env, plan0182Env);
    try {
      const f = await plan0182Site({ deliveryPreference: 'off' });
      const slot = await f.addSlot('shared', { slotType: 'network' });
      const waitingDeal = await f.addDeal(null);
      expect(await f.visit(slot)).toMatchObject({ isHouseAd: true });
      await expect(f.service.updateSlot(randomUUID(), slot.id, { adstationEnabled: true })).rejects.toThrow('unauthorized');
      await expect(f.service.updateSlot(f.promoter.id, slot.id, { adstationEnabled: 'yes' as any })).rejects.toThrow('on or off');
      const enabled = await f.service.updateSlot(f.promoter.id, slot.id, { adstationEnabled: true });
      // The website default was Off. Switching on must not stop the Network ads already running here.
      expect(enabled).toMatchObject({ slotType: 'hybrid', slotTagId: slot.slotTagId, slotDeliveryPreference: 'low', lifecycleStatus: 'active', installationStatus: 'verified' });
      const { slots } = await f.service.getSlots(f.promoter.id, f.website.id);
      expect((slots[0] as any).adstationReadiness).toMatchObject({ displayStatus: 'Live', liveEligible: true, networkMode: 'low' });

      const sponsor = await f.visit(slot);
      expect(sponsor).toMatchObject({ isHouseAd: false, imageUrl: 'https://cdn.example.test/sponsor.webp' });
      await f.delivery.logInteraction({ impToken: sponsor.impToken, type: 'impression', clientIp: '203.0.113.9', userAgent: browser } as any);
      expect((await f.service.getDirectCampaigns(f.promoter.id, f.website.id))[0]).toMatchObject({ deliveredImpressions: 1 });
      await f.service.updateSlot(f.promoter.id, slot.id, { slotDeliveryPreference: 'full' });
      expect(await f.visit(slot)).toMatchObject({ isHouseAd: true });

      await expect(f.service.updateSlot(f.promoter.id, slot.id, { adstationEnabled: false })).rejects.toThrow('last AdStation slot');
      await pool.query("update adstation_direct_campaigns set status='paused' where id=$1", [waitingDeal.id]);
      await f.service.updateSlot(f.promoter.id, slot.id, { slotDeliveryPreference: 'low' });
      expect(await f.visit(slot)).toMatchObject({ isHouseAd: true });
      expect(await f.service.updateSlot(f.promoter.id, slot.id, { adstationEnabled: false })).toMatchObject({ slotType: 'network', lifecycleStatus: 'active' });
      expect((await pool.query("select to_state from ads_supply_state_history where entity_id=$1 and dimension='slot_type' order by created_at", [slot.id])).rows)
        .toEqual([{ to_state: 'hybrid' }, { to_state: 'network' }]);
      expect((await pool.query('select count(*)::int n from billing_transactions')).rows[0].n).toBe(0);
    } finally { process.env = prior; }
  }, 30000);

  test('PLAN0182 Off needs another Network slot, and Low applies when that slot stops', async () => {
    const prior = { ...process.env }; Object.assign(process.env, plan0182Env);
    try {
      const f = await plan0182Site();
      const shared = await f.addSlot('shared', { slotType: 'hybrid' });
      await expect(f.service.updateSlot(f.promoter.id, shared.id, { slotDeliveryPreference: 'off' })).rejects.toThrow('Choose Low instead');
      await expect(f.service.updateDeliveryPreference(f.promoter.id, f.website.id, 'off')).rejects.toThrow('Choose Low instead');
      const network = await f.addSlot('network', { slotType: 'network' });
      expect(await f.service.updateSlot(f.promoter.id, shared.id, { slotDeliveryPreference: 'off' })).toMatchObject({ slotDeliveryPreference: 'off' });
      expect(await f.visit(shared)).toBeNull();
      await f.service.updateSlot(f.promoter.id, network.id, { lifecycleStatus: 'paused' });
      expect(await f.visit(shared)).toMatchObject({ isHouseAd: true });
      const { slots } = await f.service.getSlots(f.promoter.id, f.website.id);
      expect((slots.find(item => item.id === shared.id) as any).adstationReadiness.networkMode).toBe('low');
      await expect(f.service.updateSlot(f.promoter.id, (await f.addSlot('reserved', { slotType: 'consideration' })).id, { adstationEnabled: true })).rejects.toThrow('reserved');
    } finally { process.env = prior; }
  }, 30000);

  test('PLAN0182 a staff block or failed sponsor lookup leaves Network ads running', async () => {
    const prior = { ...process.env }; Object.assign(process.env, plan0182Env);
    try {
      const f = await plan0182Site();
      const shared = await f.addSlot('shared', { slotType: 'hybrid' });
      await f.addDeal(shared.id);
      expect((await f.visit(shared)).impToken).toMatch(/^direct_/);
      const lookup = jest.spyOn(f.delivery as any, 'serveDirectAd').mockRejectedValueOnce(new Error('lookup failed'));
      expect(await f.visit(shared)).toMatchObject({ isHouseAd: true });
      lookup.mockRestore();
      const staff = new AdsOperationsService(db);
      expect((await staff.adminReviewDirectSlot(shared.id, 'rejected', 'Prohibited sponsor content')).slot).toMatchObject({ lifecycleStatus: 'active' });
      expect(await f.visit(shared)).toMatchObject({ isHouseAd: true });
      await f.service.updateSlot(f.promoter.id, shared.id, { name: 'Renamed' });
      expect(await f.readSlot(shared.id)).toMatchObject({ manualReviewStatus: 'rejected', lifecycleStatus: 'active' });
      const direct = await f.addSlot('direct', { ...approvedDirect, manualReviewStatus: 'rejected' });
      await expect(f.service.submitDirectSlotForReview(f.promoter.id, direct.id)).rejects.toThrow('Contact support');
      await expect(f.visit(direct)).rejects.toThrow('not eligible');
    } finally { process.env = prior; }
  }, 30000);

  test('PLAN0182 a deal and switching AdStation off cannot both win', async () => {
    const f = await plan0182Site();
    const terms = await f.service.directTerms(f.promoter.id);
    await f.service.acceptDirectTerms(f.promoter.id, terms.version);
    for (let round = 0; round < 5; round++) {
      const slot = await f.addSlot('race-' + round, { slotType: 'hybrid' });
      const template = await f.addDeal(slot.id);
      await pool.query('delete from adstation_direct_campaigns');
      const results = await Promise.allSettled([
        f.service.createDirectCampaign(f.promoter.id, { websiteId: f.website.id, slotId: slot.id, clientName: 'Sponsor', campaignTitle: 'Race',
          destinationUrl: 'https://sponsor.example.test', mediaAssetId: template.mediaAssetId }),
        f.service.updateSlot(f.promoter.id, slot.id, { adstationEnabled: false }),
      ]);
      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
      const deals = (await pool.query("select id from adstation_direct_campaigns where status='active'")).rows.length;
      expect({ type: (await f.readSlot(slot.id)).slotType, deals }).toEqual(deals ? { type: 'hybrid', deals: 1 } : { type: 'network', deals: 0 });
    }
  }, 30000);

  async function plan0183Slot() {
    const f = await plan0182Site();
    await f.addSlot('supply', { slotType: 'network' });
    const slot = await f.addSlot('sponsors', { slotType: 'hybrid', slotDeliveryPreference: 'off' });
    const views = async (count: number) => {
      const shown: Record<string, number> = {};
      for (let i = 0; i < count; i++) {
        const ad = await f.visit(slot);
        const name = ad?.isHouseAd ? 'network' : ad?.headline ?? 'none';
        shown[name] = (shown[name] ?? 0) + 1;
      }
      return shown;
    };
    return { ...f, slot, views };
  }
  const hoursFromNow = (hours: number) => new Date(Date.now() + hours * 3600000);

  test('PLAN0183 sponsors sharing a slot take turns, even beside an older ad with no end or target', async () => {
    const prior = { ...process.env }; Object.assign(process.env, plan0182Env);
    try {
      const f = await plan0183Slot();
      await f.addDeal(null, { campaignTitle: 'Older open-ended', startsAt: hoursFromNow(-72) });
      await f.addDeal(f.slot.id, { campaignTitle: 'Newer', startsAt: hoursFromNow(-1) });
      await f.addDeal(f.slot.id, { campaignTitle: 'Does not fit', startsAt: hoursFromNow(-90) }, { width: 40, height: 40 });
      const shown = await f.views(80);
      expect(Object.keys(shown).sort()).toEqual(['Newer', 'Older open-ended']);
      // An even split of 80 falls outside 15-65 less than once in ten million runs.
      expect(shown.Newer).toBeGreaterThanOrEqual(15);
      expect(shown.Newer).toBeLessThanOrEqual(65);
    } finally { process.env = prior; }
  }, 60000);

  test('PLAN0183 an ad behind schedule goes first, whichever started first, and keeps its Low catch-up', async () => {
    const prior = { ...process.env }; Object.assign(process.env, plan0182Env);
    try {
      const f = await plan0183Slot();
      await f.addDeal(null, { campaignTitle: 'On schedule', startsAt: hoursFromNow(-72), endsAt: hoursFromNow(72), targetImpressions: 100, deliveredImpressions: 90 });
      const late = await f.addDeal(null, { campaignTitle: 'Behind', startsAt: hoursFromNow(-24), endsAt: hoursFromNow(24), targetImpressions: 1000, deliveredImpressions: 5 });
      expect(await f.views(15)).toEqual({ Behind: 15 });
      await f.service.updateSlot(f.promoter.id, f.slot.id, { slotDeliveryPreference: 'low' });
      expect(await f.views(40)).toEqual({ Behind: 40 });
      await pool.query('update adstation_direct_campaigns set delivered_impressions=1000 where id=$1', [late.id]);
      const after = await f.views(20);
      expect(after.Behind).toBeUndefined();
      expect(after['On schedule']).toBeGreaterThan(0);
    } finally { process.env = prior; }
  }, 60000);

  test('PLAN0183 a visitor can load a sponsor image only while its deal is running', async () => {
    const f = await plan0182Site();
    const slot = await f.addSlot('shared', { slotType: 'hybrid' });
    const deal = await f.addDeal(slot.id);
    const [main] = await db.select().from(schema.adsMediaAssets).where(eq(schema.adsMediaAssets.id, deal.mediaAssetId!));
    const preparation = { renditions: [{ assetId: main.id, url: '/api/v1/uploads/media/' + main.storageKey }] };
    await db.update(schema.adsMediaAssets).set({ preparation }).where(eq(schema.adsMediaAssets.id, main.id));
    const addAsset = async (patch: Record<string, unknown>) => (await db.insert(schema.adsMediaAssets).values({
      ownerId: owner, storageKey: 'plan0183-' + randomUUID(), cdnUrl: 'https://cdn.example.test/' + randomUUID(), mimeType: 'image/webp', width: 300, height: 250, bytes: 2000,
      sha256: randomUUID().replace(/-/g, '').repeat(2), status: 'ready', ...patch,
    } as any).returning())[0];
    const compact = await addAsset({ preparation });
    const unused = await addAsset({});
    const stranger = (await pool.query("insert into users(id,email,status) values($1,$2,'ACTIVE') returning id", [randomUUID(), randomUUID() + '@example.test'])).rows[0];
    const foreign = await addAsset({ ownerId: stranger.id, preparation });
    const storage = { isConfigured: () => true, statObject: async () => ({ bytes: 2000 }),
      getObjectStream: async () => ({ stream: null, contentType: 'image/webp', contentLength: 2000, totalSize: 2000 }) };
    const uploads = new UploadsService(db, {} as any, {} as any, storage as any);
    const visible = (asset: { storageKey: string }) => uploads.getMediaStream(asset.storageKey).then(() => true, (error: any) => {
      if (error?.getStatus?.() !== 404) throw error;
      return false;
    });
    const both = async () => [await visible(main), await visible(compact)];
    const update = (patch: Record<string, unknown>) => db.update(schema.adstationDirectCampaigns).set(patch)
      .where(eq(schema.adstationDirectCampaigns.id, deal.id));
    const day = 86400000;

    expect(await both()).toEqual([true, true]);
    expect([await visible(unused), await visible(foreign)]).toEqual([false, false]);
    // An ad served just before its target was met still needs its image.
    await update({ targetImpressions: 10, deliveredImpressions: 10 });
    expect(await both()).toEqual([true, true]);
    for (const status of ['paused', 'archived', 'completed'].filter(value =>
      (schema.adstationDirectCampaignStatusEnum.enumValues as readonly string[]).includes(value))) {
      await update({ status });
      expect([status, ...await both()]).toEqual([status, false, false]);
    }
    await update({ status: 'active', startsAt: new Date(Date.now() - 2 * day), endsAt: new Date(Date.now() - day) });
    expect(await both()).toEqual([false, false]);
    await update({ startsAt: new Date(Date.now() + day), endsAt: null });
    expect(await both()).toEqual([false, false]);
    await update({ startsAt: new Date(Date.now() - day) });
    expect(await both()).toEqual([true, true]);
  }, 30000);

  test('PLAN0183 a deal in chosen slots shows and counts only there', async () => {
    const prior = { ...process.env }; Object.assign(process.env, plan0182Env);
    try {
      const f = await plan0182Site();
      await f.service.acceptDirectTerms(f.promoter.id, '1.0.0');
      await f.addSlot('network', { slotType: 'network' });
      const [a, b, c] = [await f.addSlot('a', { slotType: 'hybrid', slotDeliveryPreference: 'off' }),
        await f.addSlot('b', { slotType: 'hybrid', slotDeliveryPreference: 'off' }), await f.addSlot('c', { slotType: 'hybrid', slotDeliveryPreference: 'off' })];
      const { mediaAssetId } = await f.addDeal(a.id, { status: 'paused' });
      const input = { websiteId: f.website.id, clientName: 'Sponsor', campaignTitle: 'Chosen', destinationUrl: 'https://sponsor.example.test', mediaAssetId: mediaAssetId! };
      const shows = async () => Promise.all([a, b, c].map(async slot => /^direct_/.test((await f.visit(slot).catch(error => {
        if (!/currently paused/.test(error.message)) throw error;
        return null;
      }))?.impToken ?? '')));
      const listed = async (id: string) => (await f.service.getDirectCampaigns(f.promoter.id, f.website.id)).find(item => item.id === id)!.slotIds;

      const deal = await f.service.createDirectCampaign(f.promoter.id, { ...input, slotIds: [a.id, b.id] });
      expect([a.id, b.id]).toContain(deal.slotId);
      expect((await listed(deal.id))!.sort()).toEqual([a.id, b.id].sort());
      expect(await shows()).toEqual([true, true, false]);

      // Views count in a chosen slot and are refused for one that was not chosen, even with a valid signature.
      const event = (slotId: string) => ({ impToken: new ImpressionTokenService().generateDirectToken({ servedId: randomUUID(), placementId: slotId,
        campaignId: deal.id, creativeId: mediaAssetId!, promoterId: f.promoter.id, ipHash: new ImpressionTokenService().hashIp('203.0.113.9') }), type: 'impression', clientIp: '203.0.113.9', userAgent: browser }) as any;
      await f.delivery.logInteraction(event(b.id));
      await f.delivery.logInteraction(event(c.id)).catch(() => undefined);
      expect((await pool.query('select slot_id from adstation_ad_events where direct_campaign_id=$1', [deal.id])).rows).toEqual([{ slot_id: b.id }]);

      // A chosen slot in use cannot be switched off, and pausing or losing one never moves the ad elsewhere.
      await expect(f.service.updateSlot(f.promoter.id, b.id, { adstationEnabled: false })).rejects.toThrow(/Pause or move/);
      await db.update(schema.adstationSlots).set({ lifecycleStatus: 'paused', isActive: false }).where(eq(schema.adstationSlots.id, a.id));
      expect(await shows()).toEqual([false, true, false]);
      await expect(pool.query('delete from adstation_slots where id=$1', [deal.slotId])).rejects.toThrow(/foreign key/);
      await db.update(schema.adstationSlots).set({ lifecycleStatus: 'active', isActive: true }).where(eq(schema.adstationSlots.id, a.id));

      await f.service.updateDirectCampaign(f.promoter.id, deal.id, { ...input, slotIds: [c.id] });
      expect([await listed(deal.id), await shows()]).toEqual([[c.id], [false, false, true]]);
      await f.service.updateDirectCampaign(f.promoter.id, deal.id, { ...input, slotIds: [b.id, c.id] });
      expect(await shows()).toEqual([false, true, true]);
      await f.service.updateDirectCampaign(f.promoter.id, deal.id, input);
      expect([await listed(deal.id), await shows()]).toEqual([null, [true, true, true]]);
      // Released screens still send one slot.
      await f.service.updateDirectCampaign(f.promoter.id, deal.id, { ...input, slotId: a.id });
      expect([await listed(deal.id), await shows()]).toEqual([[a.id], [true, false, false]]);
    } finally { process.env = prior; }
  }, 30000);

  test('PLAN0183 a deal cannot choose another website slot, no slots, or a retired one, and a refusal changes nothing', async () => {
    const f = await plan0182Site();
    await f.service.acceptDirectTerms(f.promoter.id, '1.0.0');
    const [a, b] = [await f.addSlot('a', { slotType: 'hybrid' }), await f.addSlot('b', { slotType: 'hybrid' })];
    const retired = await f.addSlot('retired', { slotType: 'hybrid', retiredAt: new Date() });
    const [other] = await db.insert(schema.adsPromoterWebsites).values({ promoterId: f.promoter.id, url: 'https://other.example.test',
      domain: 'other.example.test', verificationToken: randomUUID(), verificationMethod: 'dns_txt' }).returning();
    const foreign = await f.addSlot('foreign', { slotType: 'hybrid', websiteId: other.id });
    const { mediaAssetId } = await f.addDeal(a.id, { status: 'paused' });
    const input = { websiteId: f.website.id, clientName: 'Sponsor', campaignTitle: 'Chosen', destinationUrl: 'https://sponsor.example.test', mediaAssetId: mediaAssetId! };
    const deal = await f.service.createDirectCampaign(f.promoter.id, { ...input, slotIds: [a.id, b.id] });
    for (const slotIds of [[a.id, foreign.id], [a.id, randomUUID()], [], [a.id, retired.id]]) {
      await expect(f.service.createDirectCampaign(f.promoter.id, { ...input, slotIds })).rejects.toThrow();
      await expect(f.service.updateDirectCampaign(f.promoter.id, deal.id, { ...input, slotIds })).rejects.toThrow();
    }
    const deals = await f.service.getDirectCampaigns(f.promoter.id, f.website.id);
    expect(deals).toHaveLength(2);
    expect(deals.find(item => item.id === deal.id)!.slotIds!.sort()).toEqual([a.id, b.id].sort());
    await pool.query('delete from adstation_direct_campaigns');
    expect((await pool.query('select count(*)::int n from adstation_direct_campaign_slots')).rows[0].n).toBe(0);
  }, 30000);

  test('PLAN0183 many older ads that do not fit cannot hide a newer one that does', async () => {
    const prior = { ...process.env }; Object.assign(process.env, plan0182Env);
    try {
      const f = await plan0183Slot();
      for (let i = 0; i < 55; i++) await f.addDeal(null, { campaignTitle: 'Small ' + i, startsAt: hoursFromNow(-48) }, { width: 40, height: 40 });
      await f.addDeal(null, { campaignTitle: 'Fits', startsAt: hoursFromNow(-1) });
      expect(await f.views(5)).toEqual({ Fits: 5 });
    } finally { process.env = prior; }
  }, 60000);

  const browser = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0 Safari/537.36';
  const settle = () => new Promise(done => setTimeout(done, 350)); // Clicks under 300 ms are not counted.

  test('PLAN0218 one sponsor deal from start to end moves no money', async () => {
    const prior = { ...process.env }; Object.assign(process.env, plan0182Env);
    try {
      const f = await plan0182Site();
      const slot = await f.addSlot('walk', { slotType: 'network' });
      const [asset] = await db.insert(schema.adsMediaAssets).values({ ownerId: owner, storageKey: 'plan0218-' + randomUUID(),
        cdnUrl: 'https://cdn.example.test/bakery.webp', mimeType: 'image/webp', width: 300, height: 250, bytes: 2000,
        sha256: 'b'.repeat(64), status: 'ready' }).returning();
      const dto: any = { websiteId: f.website.id, slotIds: [slot.id], clientName: 'Bakery', campaignTitle: 'Bread',
        destinationUrl: 'https://bakery.example.test/', mediaAssetId: asset.id };
      await f.service.acceptDirectTerms(f.promoter.id, '1.0.0');
      await expect(f.service.createDirectCampaign(f.promoter.id, dto)).rejects.toThrow('Turn on AdStation');
      await f.service.updateSlot(f.promoter.id, slot.id, { adstationEnabled: true });
      expect(await f.visit(slot)).toMatchObject({ isHouseAd: true });
      const deal = await f.service.createDirectCampaign(f.promoter.id, dto);
      const ad = await f.visit(slot);
      const event = (type: string, extra = {}) => f.delivery.logInteraction({ impToken: ad.impToken, type, clientIp: '203.0.113.9', userAgent: browser, ...extra } as any);
      await event('impression'); await event('impression');
      await event('viewable_impression', { visibleRatio: 0.2, durationSeconds: 1 });
      await event('viewable_impression', { visibleRatio: 0.8, durationSeconds: 1.2 });
      await settle();
      for (let i = 0; i < 2; i++) expect(await f.delivery.handleClick(ad.impToken, '203.0.113.9', browser)).toBe('https://bakery.example.test/');
      expect((await f.service.websiteAnalytics(f.promoter.id, f.website.id, new Date(Date.now() - 60000), new Date(Date.now() + 60000))).rows)
        .toMatchObject([{ source: 'direct', dealId: deal.id, views: 1, clicks: 1 }]);
      await f.service.updateDirectCampaign(f.promoter.id, deal.id, { ...dto, status: 'paused', mediaAssetId: undefined });
      expect(await f.visit(slot)).toMatchObject({ isHouseAd: true });
      await f.service.updateDirectCampaign(f.promoter.id, deal.id, { ...dto, status: 'active' });
      expect((await f.visit(slot)).impToken).toMatch(/^direct_/);
      await f.service.updateDirectCampaign(f.promoter.id, deal.id, { ...dto, status: 'archived' });
      expect(await f.visit(slot)).toMatchObject({ isHouseAd: true });
      for (const table of ['billing_transactions', 'ads_promoter_settlement_items', 'ads_settlement_claims'])
        expect((await pool.query('select count(*)::int n from ' + table)).rows[0].n).toBe(0);
    } finally { process.env = prior; }
  }, 60000);

  test('PLAN0218 robot, too-fast and repeated sponsor clicks open the link but are not counted', async () => {
    const prior = { ...process.env }; Object.assign(process.env, plan0182Env);
    try {
      const f = await plan0182Site();
      const slot = await f.addSlot('shared', { slotType: 'hybrid' });
      const deal = await f.addDeal(slot.id);
      const counted = async () => (await pool.query('select delivered_impressions::int views, delivered_clicks::int clicks from adstation_direct_campaigns where id=$1', [deal.id])).rows[0];
      const click = async (ip: string, agent: string | undefined, wait = true) => {
        const ad = await f.visit(slot);
        if (wait) await settle();
        expect(await f.delivery.handleClick(ad.impToken, ip, agent)).toBe('https://sponsor.example.test/');
      };
      const robotAd = await f.visit(slot);
      await f.delivery.logInteraction({ impToken: robotAd.impToken, type: 'impression', clientIp: '203.0.113.9', userAgent: 'Googlebot/2.1' } as any);
      await click('203.0.113.9', 'Googlebot/2.1');
      await click('203.0.113.9', undefined);
      await click('203.0.113.9', browser, false);
      expect(await counted()).toEqual({ views: 0, clicks: 0 });
      const ads = [await f.visit(slot), await f.visit(slot), await f.visit(slot)];
      await settle();
      await Promise.all(ads.map(ad => f.delivery.handleClick(ad.impToken, '203.0.113.9', browser)));
      expect(await counted()).toEqual({ views: 0, clicks: 1 });
      await click('198.51.100.7', browser);
      expect(await counted()).toEqual({ views: 0, clicks: 2 });
      for (const expected of [3, 4, 4]) { // The first visitor reaches three an hour, then stops counting.
        await pool.query("update adstation_ad_events set created_at=created_at - interval '1 minute'");
        await click('203.0.113.9', browser);
        expect((await counted()).clicks).toBe(expected);
      }
      for (let view = 0; view < 27; view++) { // Views stop counting at 25 an hour.
        const ad = await f.visit(slot);
        await f.delivery.logInteraction({ impToken: ad.impToken, type: 'impression', clientIp: '203.0.113.9', userAgent: browser } as any);
      }
      expect((await counted()).views).toBe(25);
    } finally { process.env = prior; }
  }, 60000);

  test('PLAN0218 an ad that just stopped still opens uncounted, unless staff removed or blocked it', async () => {
    const prior = { ...process.env }; Object.assign(process.env, plan0182Env);
    try {
      const f = await plan0182Site();
      const slot = await f.addSlot('shared', { slotType: 'hybrid' });
      const deal = await f.addDeal(slot.id);
      const ad = await f.visit(slot);
      await settle();
      const go = () => f.delivery.handleClick(ad.impToken, '203.0.113.9', browser);
      for (const change of ["status='paused'", "status='active', starts_at=now()-interval '2 days', ends_at=now()-interval '1 minute'"]) {
        await pool.query('update adstation_direct_campaigns set ' + change + ' where id=$1', [deal.id]);
        expect(await go()).toBe('https://sponsor.example.test/');
      }
      expect((await pool.query('select count(*)::int n from adstation_ad_events')).rows[0].n).toBe(0);
      await pool.query('update adstation_direct_campaigns set ends_at=null where id=$1', [deal.id]);
      for (const [table, column, blocked, open] of [['adstation_slots', 'manual_review_status', "'rejected'", "'not_submitted'"],
        ['adstation_slots', 'lifecycle_status', "'suspended'", "'active'"], ['ads_promoter_websites', 'is_suspended', 'true', 'false']]) {
        await pool.query(`update ${table} set ${column}=${blocked}`);
        await expect(go()).rejects.toThrow('unavailable');
        await pool.query(`update ${table} set ${column}=${open}`);
      }
      await expect(f.service.removeDirectCampaign(deal.id, randomUUID(), ' ')).rejects.toThrow('reason');
      expect(await f.service.removeDirectCampaign(deal.id, owner, 'Misleading link')).toMatchObject({ status: 'archived' });
      expect((await pool.query("select reason from ads_supply_state_history where entity_id=$1", [deal.id])).rows).toEqual([{ reason: 'Misleading link' }]);
      await expect(go()).rejects.toThrow('unavailable');
      expect(await f.visit(slot)).toMatchObject({ isHouseAd: true });
    } finally { process.env = prior; }
  }, 60000);

  test('PLAN0218 finished deals do not stop AdStation being turned off, but running and scheduled ones do', async () => {
    const f = await plan0182Site();
    const slot = await f.addSlot('shared', { slotType: 'hybrid' });
    const deal = await f.addDeal(slot.id);
    const set = (change: string) => pool.query('update adstation_direct_campaigns set ' + change + ' where id=$1', [deal.id]);
    const off = () => f.service.updateSlot(f.promoter.id, slot.id, { adstationEnabled: false });
    await expect(off()).rejects.toThrow('Pause or move');
    await set("starts_at=now()+interval '1 day', ends_at=now()+interval '2 days'");
    await expect(off()).rejects.toThrow('Pause or move');
    await set("starts_at=now()-interval '2 days', ends_at=now()-interval '1 minute'");
    expect(await off()).toMatchObject({ slotType: 'network' });
    await f.service.updateSlot(f.promoter.id, slot.id, { adstationEnabled: true });
    await set('ends_at=null, target_impressions=5, delivered_impressions=5');
    expect(await off()).toMatchObject({ slotType: 'network' });
  });

  test('PLAN0218 reading website health changes nothing', async () => {
    const f = await plan0182Site({ createdAt: new Date(Date.now() - 72 * 3600000) });
    const read = async () => (await pool.query('select * from ads_promoter_websites where id=$1', [f.website.id])).rows[0];
    const before = await read();
    expect(await f.service.checkConsiderationSlotHealth(f.website.id, f.promoter.id)).toEqual({ status: 'healthy' });
    expect(await read()).toEqual(before);
  });

  test('PLAN0182 migration keeps existing hybrid slots on Network ads until the owner opts in', async () => {
    const f = await plan0182Site();
    const old = await f.addSlot('old', { slotType: 'hybrid' }), direct = await f.addSlot('direct', approvedDirect);
    await pool.query(readFileSync(resolve(__dirname, '../../../database/migrations/0063_hybrid_slots_need_owner_choice.sql'), 'utf8'));
    expect([(await f.readSlot(old.id)).slotType, (await f.readSlot(direct.id)).slotType]).toEqual(['network', 'direct']);
  });

  test('PLAN0177 request-triggered ownership preserves overdue proof until a definitive result', async () => {
    const [promoter] = await db.insert(schema.adsPromoters).values({ userId: owner, type: 'WEBSITE' }).returning();
    const token = randomUUID();
    const expiry = new Date(Date.now() - 86400000);
    const [site] = await db.insert(schema.adsPromoterWebsites).values({
      promoterId: promoter.id, domain: 'publisher.example.test', url: 'https://publisher.example.test',
      verificationToken: token, verificationMethod: 'html_file_and_meta_tag', verificationStatus: 'verified',
      verificationExpiresAt: expiry, policyStatus: 'approved', isActive: true,
    }).returning();
    const proofModule = require('../../../api/ads-api/src/modules/verification/website-proof');
    const fetchProof = jest.spyOn(proofModule, 'fetchWebsiteProof').mockRejectedValueOnce(new Error('Temporary website outage'))
      .mockResolvedValue('<head><meta name="crimfig-site-verification" content="' + token + '"></head>');
    const read = async () => (await pool.query(
      'select verification_status, verification_expires_at, verified_at, policy_status from ads_promoter_websites where id = $1',
      [site.id],
    )).rows[0];
    try {
      const worker = new VerificationService(db);
      await worker['renewRequestedWebsite'](site);
      expect(await read()).toMatchObject({
        verification_status: 'verified', verification_expires_at: expiry, policy_status: 'approved',
      });
      await worker['renewRequestedWebsite'](site);
      expect(fetchProof).toHaveBeenCalledTimes(1);
      await pool.query("update ads_promoter_websites set last_automatic_verification_attempt_at = now() - interval '25 hours' where id = $1", [site.id]);
      await Promise.all([worker['renewRequestedWebsite'](site), new VerificationService(db)['renewRequestedWebsite'](site)]);
      const renewed = await read();
      expect(renewed).toMatchObject({ verification_status: 'verified', policy_status: 'approved' });
      expect(renewed.verification_expires_at.getTime() - renewed.verified_at.getTime()).toBe(30 * 86400000);
      await pool.query("update ads_promoter_websites set verification_expires_at = now() - interval '1 day', last_automatic_verification_attempt_at = null where id = $1", [site.id]);
      fetchProof.mockResolvedValueOnce('<head></head>');
      await worker['renewRequestedWebsite'](site);
      expect(await read()).toMatchObject({ verification_status: 'failed', verification_expires_at: null, policy_status: 'approved' });
      const events = await pool.query(
        "select reason, actor_role from ads_supply_state_history where entity_id = $1 and dimension = 'ownership_status' order by created_at",
        [site.id],
      );
      expect(events.rows).toEqual([
        { reason: 'OWNERSHIP_RENEWAL_INCONCLUSIVE', actor_role: 'system' },
        { reason: 'OWNERSHIP_RENEWED', actor_role: 'system' },
        { reason: 'OWNERSHIP_PROOF_REMOVED', actor_role: 'system' },
      ]);
    } finally {
      fetchProof.mockRestore();
    }
  });

  test('PLAN0131 owners can switch verification methods without losing good proof on alternate failure', async () => {
    const [promoter] = await db.insert(schema.adsPromoters).values({ userId: owner, type: 'WEBSITE' }).returning();
    const token = randomUUID();
    const expiry = new Date(Date.now() + 86400000);
    const [site] = await db.insert(schema.adsPromoterWebsites).values({
      promoterId: promoter.id, domain: 'publisher.example.test', url: 'https://publisher.example.test',
      verificationToken: token, verificationMethod: 'dns_txt', verificationStatus: 'verified',
      verificationExpiresAt: expiry, policyStatus: 'approved',
    }).returning();
    const proofModule = require('../../../api/ads-api/src/modules/verification/website-proof');
    const fetchProof = jest.spyOn(proofModule, 'fetchWebsiteProof').mockResolvedValueOnce('<head></head>')
      .mockResolvedValue('<head><meta name="crimfig-site-verification" content="' + token + '"></head>');
    try {
      const service = new VerificationService(db);
      await expect(service.verifyWebsite(promoter.id, site.id, 'other')).rejects.toThrow('Unsupported verification method');
      await expect(service.verifyWebsite(randomUUID(), site.id, 'html_meta')).rejects.toThrow('Website not found');
      expect(fetchProof).not.toHaveBeenCalled();
      await expect(service.verifyWebsite(promoter.id, site.id, 'html_meta')).resolves.toMatchObject({
        isVerified: false, status: 'verified',
        website: { verificationMethod: 'dns_txt', verificationExpiresAt: expiry, policyStatus: 'approved' },
      });
      await expect(service.verifyWebsite(promoter.id, site.id, 'html_meta')).rejects.toThrow('attempted recently');
      await pool.query('update ads_promoter_websites set last_verification_attempt_at = null where id = $1', [site.id]);
      await expect(service.verifyWebsite(promoter.id, site.id, 'html_meta')).resolves.toMatchObject({
        isVerified: true, status: 'verified',
        website: { verificationMethod: 'html_file_and_meta_tag', policyStatus: 'approved' },
      });
      const views=await new PromotersService(db).getWebsites(promoter.id);
      const view=views.find(item=>item.id===site.id)!;
      expect(view.ownershipChecks.html_meta.status).toBe('verified');
      expect(view.ownershipChecks.dns_txt.status).toBe('verified');
    } finally {
      fetchProof.mockRestore();
    }
  });

  test('PLAN0131 failed alternate verification preserves previously verified ownership', async () => {
    const [promoter] = await db.insert(schema.adsPromoters).values({ userId: owner, type: 'WEBSITE' }).returning();
    const [site] = await db.insert(schema.adsPromoterWebsites).values({
      promoterId: promoter.id, domain: 'publisher.example.test', url: 'https://publisher.example.test',
      verificationToken: randomUUID(), verificationMethod: 'dns_txt', verificationStatus: 'verified',
      verificationExpiresAt: new Date(Date.now() - 60000), policyStatus: 'approved',
    }).returning();
    const proofModule = require('../../../api/ads-api/src/modules/verification/website-proof');
    const fetchProof = jest.spyOn(proofModule, 'fetchWebsiteProof').mockResolvedValue('<head></head>');
    try {
      await expect(new VerificationService(db).verifyWebsite(promoter.id, site.id, 'html_meta'))
        .resolves.toMatchObject({ isVerified: false, status: 'verified' });
      const { rows } = await pool.query(
        'select verification_status, verification_method, verification_expires_at, policy_status from ads_promoter_websites where id = $1',
        [site.id],
      );
      expect(rows).toEqual([{
        verification_status: 'verified', verification_method: 'dns_txt',
        verification_expires_at: site.verificationExpiresAt, policy_status: 'approved',
      }]);
    } finally {
      fetchProof.mockRestore();
    }
  });

  test('PLAN0131 HTML verification preserves legacy DNS proof with its original expiry', async () => {
    const [promoter] = await db.insert(schema.adsPromoters).values({ userId: owner, type: 'WEBSITE' }).returning();
    const token = randomUUID();
    const verifiedAt = new Date(Date.now() - 86400000);
    const [site] = await db.insert(schema.adsPromoterWebsites).values({
      promoterId: promoter.id, domain: 'publisher.example.test', url: 'https://publisher.example.test',
      verificationToken: token, verificationMethod: 'dns_txt', verificationStatus: 'verified',
      verifiedAt, verificationExpiresAt: new Date(verifiedAt.getTime() + 30 * 86400000),
    }).returning();
    const proofModule = require('../../../api/ads-api/src/modules/verification/website-proof');
    const fetchProof = jest.spyOn(proofModule, 'fetchWebsiteProof')
      .mockResolvedValue('<head><meta name="crimfig-site-verification" content="' + token + '"></head>');
    try {
      await expect(new VerificationService(db).verifyWebsite(promoter.id, site.id, 'html_meta'))
        .resolves.toMatchObject({ isVerified: true });
      const websites = await new PromotersService(db).getWebsites(promoter.id);
      expect(websites.find(website => website.id === site.id)).toMatchObject({
        verificationMethod: 'html_file_and_meta_tag',
        ownershipChecks: {
          dns_txt: { status: 'verified', checkedAt: verifiedAt },
          html_meta: { status: 'verified' },
        },
      });
    } finally {
      fetchProof.mockRestore();
    }
  });

  test('PLAN0131 concurrent owner attempts persist only one result and its evidence', async () => {
    const [promoter] = await db.insert(schema.adsPromoters).values({ userId: owner, type: 'WEBSITE' }).returning();
    const token = randomUUID();
    const [site] = await db.insert(schema.adsPromoterWebsites).values({
      promoterId: promoter.id, domain: 'publisher.example.test', url: 'https://publisher.example.test',
      verificationToken: token, verificationMethod: 'html_file_and_meta_tag',
    }).returning();
    let releaseFirstFetch!: (html: string) => void;
    const firstFetch = new Promise<string>(resolve => { releaseFirstFetch = resolve; });
    let signalFirstFetchStarted!: () => void;
    const firstFetchStarted = new Promise<void>(resolve => { signalFirstFetchStarted = resolve; });
    const proofModule = require('../../../api/ads-api/src/modules/verification/website-proof');
    const fetchProof = jest.spyOn(proofModule, 'fetchWebsiteProof').mockImplementationOnce(() => {
      signalFirstFetchStarted();
      return firstFetch;
    }).mockResolvedValueOnce('<head><meta name="crimfig-site-verification" content="' + token + '"></head>');
    const service = new VerificationService(db);
    const firstAttempt = Promise.allSettled([service.verifyWebsite(promoter.id, site.id, 'html_meta')]);
    try {
      await Promise.race([firstFetchStarted, firstAttempt.then(() => {
        throw new Error('First verification completed before reaching the proof fixture');
      })]);
      await expect(service.verifyWebsite(promoter.id, site.id, 'html_meta'))
        .resolves.toMatchObject({ isVerified: true, status: 'verified' });
      releaseFirstFetch('<head></head>');
      const [result] = await firstAttempt;
      expect(result).toMatchObject({
        status: 'rejected', reason: { message: 'Another verification attempt finished. Reload and try again.' },
      });
      const { rows } = await pool.query(
        'select dimension, to_state from ads_supply_state_history where entity_id = $1 order by dimension',
        [site.id],
      );
      expect(rows).toEqual([
        { dimension: 'ownership_check_html_meta', to_state: 'verified' },
        { dimension: 'ownership_status', to_state: 'verified' },
      ]);
      const websites = await new PromotersService(db).getWebsites(promoter.id);
      expect(websites.find(website => website.id === site.id)).toMatchObject({
        verificationStatus: 'verified', ownershipChecks: { html_meta: { status: 'verified' } },
      });
    } finally {
      releaseFirstFetch('<head></head>');
      await firstAttempt;
      fetchProof.mockRestore();
    }
  });

  test('PLAN0121 staff meta retest records ownership evidence without clearing deactivation', async () => {
    const [promoter] = await db.insert(schema.adsPromoters).values({ userId: owner, type: 'WEBSITE' }).returning();
    const token = randomUUID();
    const [site] = await db.insert(schema.adsPromoterWebsites).values({
      promoterId: promoter.id, domain: 'publisher.example.test', url: 'https://publisher.example.test',
      verificationToken: token, verificationMethod: 'dns_txt', verificationStatus: 'failed',
      policyStatus: 'suspended', isSuspended: true,
    }).returning();
    const proofModule = require('../../../api/ads-api/src/modules/verification/website-proof');
    const fetchProof = jest.spyOn(proofModule, 'fetchWebsiteProof').mockResolvedValue(
      '<head><meta name="crimfig-site-verification" content="' + token + '"></head>',
    );
    try {
      const service = new VerificationService(db);
      await expect(service.retestWebsite(site.id, 'unsupported', owner)).rejects.toThrow('Unsupported verification method');
      expect(fetchProof).not.toHaveBeenCalled();
      await expect(service.retestWebsite(site.id, 'html_meta', owner)).resolves.toMatchObject({
        isVerified: true, status: 'verified',
        website: { verificationMethod: 'html_file_and_meta_tag', policyStatus: 'suspended', isSuspended: true },
      });
      await expect(service.retestWebsite(site.id, 'html_meta', owner)).rejects.toThrow('attempted recently');
      expect(fetchProof).toHaveBeenCalledTimes(1);
      expect((await pool.query("select to_state, actor_id, reason from ads_supply_state_history where entity_id=$1 and dimension='ownership_status'", [site.id])).rows)
        .toEqual([{ to_state: 'verified', actor_id: owner, reason: 'OWNERSHIP_RETEST_CONFIRMED_HTML_META' }]);
    } finally {
      fetchProof.mockRestore();
    }
  });

  test('PLAN0122 sorts filtered websites before pagination', async () => {
    const [promoter] = await db.insert(schema.adsPromoters).values({ userId: owner, type: 'WEBSITE' }).returning();
    const [older, newer] = await db.insert(schema.adsPromoterWebsites).values(
      ['zulu', 'alpha'].map((name, index) => ({
        promoterId: promoter.id, domain: `${name}.plan0122.test`, url: `https://${name}.plan0122.test`,
        verificationToken: randomUUID(), verificationMethod: 'dns_txt' as const,
        createdAt: new Date(Date.UTC(2026, 0, index + 1)),
      })),
    ).returning();
    await db.insert(schema.adstationSlots).values({
      websiteId: older.id, promoterId: promoter.id, name: 'Sort fixture', slotTagId: 'cf-slot-plan0122',
      slotType: 'network', format: 'banner', lifecycleStatus: 'testing', isActive: true,
    });
    const service = new AdsOperationsService(db);
    const first = await service.adminListWebsites(1, 1, 'plan0122.test');
    expect(first.items.map((row: { id: string }) => row.id)).toEqual([newer.id]);
    expect(first.total).toBe(2);
    for (const direction of ['asc', 'desc']) {
      const a = await service.adminListWebsites(1, 1, 'plan0122.test', undefined, undefined, 'slots', direction);
      const b = await service.adminListWebsites(2, 1, 'plan0122.test', undefined, undefined, 'slots', direction);
      expect([a.items[0].slotCount, b.items[0].slotCount]).toEqual(direction === 'asc' ? [0, 1] : [1, 0]);
    }
  });

  test('PLAN0121 deactivation prevents new House fallback issuance', async () => {
    const [promoter] = await db.insert(schema.adsPromoters).values({ userId: owner, type: 'WEBSITE' }).returning();
    const [site] = await db.insert(schema.adsPromoterWebsites).values({
      promoterId: promoter.id, domain: 'publisher.example.test', url: 'https://publisher.example.test',
      verificationToken: randomUUID(), verificationMethod: 'dns_txt', verificationStatus: 'verified',
      verificationExpiresAt: new Date(Date.now() + 86400000), policyStatus: 'testing',
    }).returning();
    const [slot] = await db.insert(schema.adstationSlots).values({
      websiteId: site.id, promoterId: promoter.id, name: 'Deactivation fixture', slotTagId: 'cf-slot-plan0121',
      slotType: 'network', format: 'banner', lifecycleStatus: 'testing', isActive: true,
    }).returning();
    await db.insert(schema.adsHouseCreatives).values({
      title: 'House fixture', headline: 'House fixture', bodyText: 'Local test', adType: 'image', imageUrl: 'https://media.example.test/house.png', format: 'banner',
    });
    const tokens = { assertConfigured: () => undefined, hashIp: () => 'fixture-ip-hash', generateToken: () => 'fixture-token' };
    const delivery = new DeliveryService(db, tokens as any, new AuctionEngineService(), new FraudRulesService());
    const serveFallback = () => (delivery as any).serveHouseOrShadowAd({
      requestId: randomUUID(), slotTagId: slot.slotTagId, slotId: slot.id, websiteId: site.id,
      promoterId: promoter.id, placementId: null, format: 'banner', inventoryClass: 'house',
      deliveryMode: 'normal', trafficRiskStatus: 'normal', clientIp: '192.0.2.1',
      fallbackReasonCode: 'DELIVERY_DEADLINE_EXCEEDED',
    });
    const operations = new AdsOperationsService(db);
    await expect(operations.reviewWebsitePolicy(site.id, 'suspended', 'Deactivate test website', owner, 9))
      .rejects.toThrow('Website policy changed');
    await operations.reviewWebsitePolicy(site.id, 'suspended', 'Deactivate test website', owner, 1);
    await expect(delivery.getAdForPlacement(slot.slotTagId, '192.0.2.1', 'Fixture browser', site.domain))
      .rejects.toThrow('not verified or eligible');
    await expect(serveFallback()).rejects.toThrow('Ad delivery is unavailable');
    expect((await pool.query('select count(*)::int n from ads_serves where slot_id=$1', [slot.id])).rows[0].n).toBe(0);
    const [saved] = await db.select().from(schema.adsPromoterWebsites).where(eq(schema.adsPromoterWebsites.id, site.id));
    expect(saved).toMatchObject({ policyStatus: 'suspended', isSuspended: true, policyRevision: 2 });
    expect((await pool.query('select to_state, actor_id from ads_supply_state_history where entity_id=$1', [site.id])).rows)
      .toEqual([{ to_state: 'suspended', actor_id: owner }]);
  });

  test('PLAN0080 website policy HTTP enforces staff, ownership, atomic history and concurrent revisions',async()=>{
    const staff=randomUUID();await pool.query("insert into users(id,email,status) values($1,'staff@example.test','ACTIVE')",[staff]);
    const [promoter]=await db.insert(schema.adsPromoters).values({userId:owner,type:'WEBSITE'}).returning();
    const [site]=await db.insert(schema.adsPromoterWebsites).values({promoterId:promoter.id,url:'https://publisher.example.test',domain:'publisher.example.test',verificationToken:randomUUID(),verificationMethod:'dns_txt',verificationStatus:'verified',verificationExpiresAt:null,policyStatus:'testing'}).returning();
    @Module({controllers:[AdsOperationsController],providers:[{provide:AdsOperationsService,useValue:new AdsOperationsService(db)},{provide:PromotersService,useValue:new PromotersService(db)},{provide:SetupChecksService,useValue:{}}]})class WebsitePolicyModule{}
    const jwt=new JwtService({secret:'plan0080-local-test-key'}),grants={rolesFor:(id:string)=>id===staff?['ads_admin']:[]}as unknown as AdsStaffGrants;
    const app=await NestFactory.create(WebsitePolicyModule,{logger:false});app.setGlobalPrefix('api/v1');app.useGlobalGuards(new AdsAccessGuard(jwt,new Reflector(),db,grants));await app.listen(0,'127.0.0.1');
    const post=async(actor:string|undefined,decision='approved',id=site.id,reason='Local fixture suitability review',namespace='adstation/admin')=>{const response=await fetch((await app.getUrl())+'/api/v1/'+namespace+'/websites/'+id+'/policy',{method:'POST',headers:{'Content-Type':'application/json',...(actor?{Authorization:'Bearer '+jwt.sign({sub:actor,email:'fixture@example.test',type:'access'},{expiresIn:'2m'})}:{})},body:JSON.stringify({decision,reason}),signal:AbortSignal.timeout(5000)});return {status:response.status,body:await response.json()as any};};
    const read=async()=>({site:(await pool.query('select policy_status,policy_revision from ads_promoter_websites where id=$1',[site.id])).rows[0],history:(await pool.query('select from_state,to_state,actor_id from ads_supply_state_history where entity_id=$1',[site.id])).rows});
    try{
      expect((await post(undefined)).status).toBe(401);expect((await post(owner)).status).toBe(403);expect((await post(staff,'invalid')).status).toBe(400);expect((await post(staff,'approved','invalid-uuid')).status).toBe(400);expect((await post(staff,'approved',site.id,'x'.repeat(1001))).status).toBe(400);expect((await post(staff)).status).toBe(400);expect((await read()).history).toHaveLength(0);
      await pool.query("update ads_promoter_websites set verification_expires_at=now()-interval '1 day' where id=$1",[site.id]);
      await pool.query("create function fail_website_history() returns trigger language plpgsql as $$ begin raise exception 'injected history failure'; end $$");await pool.query('create trigger fail_website_history before insert on ads_supply_state_history for each row execute function fail_website_history()');
      try{expect((await post(staff)).status).toBe(500);const r=await read();expect(r.site.policy_status).toBe('testing');expect(r.site.policy_revision).toBe(1);expect(r.history).toHaveLength(0);}finally{await pool.query('drop trigger fail_website_history on ads_supply_state_history');await pool.query('drop function fail_website_history()');}
      expect((await post(owner,'approved',site.id,'Local fixture suitability review','admin/ads')).status).toBe(403);
      const approved=await post(staff,'approved',site.id,'Local fixture suitability review','admin/ads');expect(approved.status).toBe(201);expect(approved.body.data.policyStatus).toBe('approved');expect((await read()).history).toEqual([{from_state:'testing',to_state:'approved',actor_id:staff}]);
      const concurrent=await Promise.all([post(staff,'testing'),post(staff,'approved')]);expect(concurrent.map(r=>r.status)).toEqual([201,201]);expect(new Set(concurrent.map(r=>r.body.data.policyRevision)).size).toBe(2);const final=await read();expect(final.site.policy_revision).toBe(4);expect(final.history).toHaveLength(3);expect((await pool.query('select count(*)::int n from billing_transactions')).rows[0].n).toBe(0);
    }finally{await app.close();}
  });

  test('parallel account initialization creates one profile and one default consent', async () => {
    const service = new PromotersService(db);
    const types = ['WEBSITE', 'MOBILE_APP', 'INDIVIDUAL', 'INDIVIDUAL', 'WEBSITE', 'MOBILE_APP', 'INDIVIDUAL'] as const;
    const results = await Promise.all(types.map(type => service.getOrCreatePromoter(owner, type)));
    expect(new Set(results.map(result => result.id)).size).toBe(1);
    expect((await pool.query('select count(*)::int count from ads_promoters')).rows[0].count).toBe(1);
    expect((await pool.query('select consent_given from ads_reels_consents')).rows).toEqual([{ consent_given: 0 }]);
    await pool.query('update ads_reels_consents set consent_given=1');
    await Promise.all(types.map(type => service.getOrCreatePromoter(owner, type)));
    expect((await pool.query('select consent_given from ads_reels_consents')).rows).toEqual([{ consent_given: 1 }]);
    const profile = await service.getOrCreatePromoter(owner);
    expect(profile.id).toBe(results[0].id);
    expect(profile.displayName).toBe('CrimFig Publisher');
  });
  test('PLAN0150 Direct event claims and counters roll back together and concurrent replays count once', async () => {
    const promoter = await new PromotersService(db).getOrCreatePromoter(owner, 'WEBSITE');
    const [website] = await db.insert(schema.adsPromoterWebsites).values({
      promoterId: promoter.id, url: 'https://direct.example.test', domain: 'direct.example.test',
      verificationToken: randomUUID(), verificationMethod: 'dns_txt',
    }).returning();
    const [campaign] = await db.insert(schema.adstationDirectCampaigns).values({
      websiteId: website.id, promoterId: promoter.id, clientName: 'Fixture client',
      campaignTitle: 'Direct fixture', destinationUrl: website.url,
    }).returning();
    const service = new AdstationService(db);
    const input = {
      directCampaignId: campaign.id, websiteId: website.id, promoterId: promoter.id,
      eventType: 'impression' as const, idempotencyKey: randomUUID(),
    };
    await pool.query("create function reject_direct_counter() returns trigger language plpgsql as $$ begin raise exception 'injected direct counter failure'; end $$");
    await pool.query('create trigger reject_direct_counter before update on adstation_direct_campaigns for each row execute function reject_direct_counter()');
    try {
      await expect(service.recordDirectEvent(input)).rejects.toThrow();
      expect((await pool.query('select id from adstation_ad_events')).rows).toEqual([]);
    } finally {
      await pool.query('drop trigger reject_direct_counter on adstation_direct_campaigns');
      await pool.query('drop function reject_direct_counter()');
    }

    const retries = await Promise.all(Array.from({ length: 4 }, () => service.recordDirectEvent(input)));
    expect(retries.map(result => result.status).sort())
      .toEqual(['duplicate_ignored', 'duplicate_ignored', 'duplicate_ignored', 'recorded']);
    expect(new Set(retries.map(result => result.eventId)).size).toBe(1);
    await expect(service.recordDirectEvent({ ...input, eventType: 'click' })).rejects.toThrow('Direct event identity changed');
    const distinct = await Promise.all(Array.from({ length: 4 }, () => service.recordDirectEvent({
      ...input, idempotencyKey: randomUUID(),
    })));
    expect(distinct.every(event => event.status === 'recorded')).toBe(true);
    expect((await pool.query('select delivered_impressions::int, delivered_clicks::int from adstation_direct_campaigns')).rows)
      .toEqual([{ delivered_impressions: 5, delivered_clicks: 0 }]);
    expect((await pool.query('select count(*)::int as events from adstation_ad_events')).rows).toEqual([{ events: 5 }]);
    expect((await pool.query('select id from billing_transactions')).rows).toEqual([]);
  });
  test('consent initialization failure rolls back a new promoter and a retry recovers', async () => {
    await pool.query("create function reject_consent() returns trigger language plpgsql as $$ begin raise exception 'injected consent failure'; end $$");
    await pool.query('create trigger fail_consent before insert on ads_reels_consents for each row execute function reject_consent()');
    try {
      await expect(new PromotersService(db).getOrCreatePromoter(owner)).rejects.toThrow();
      expect((await pool.query('select count(*)::int count from ads_promoters')).rows[0].count).toBe(0);
    } finally {
      await pool.query('drop trigger fail_consent on ads_reels_consents');
      await pool.query('drop function reject_consent()');
    }
    await new PromotersService(db).getOrCreatePromoter(owner);
    expect((await pool.query('select count(*)::int count from ads_reels_consents')).rows[0].count).toBe(1);
  });
  const fx = () => fixedRates(fixedRate(100, 100, rateId));
  const realRates = () => new CrimfigRateService(db, new ExchangeRateService(db));
  /** A saved CrimFig rate whose sell side is exactly 100. */
  const sellAt100 = () => db.insert(schema.billingExchangeRates).values({source:'monierate',...providerRow('101.522843'),fetchedAt:new Date()});
  /** Earnings can be withdrawn at once, so these tests need no 7-day-old deposit. */
  const earned = (cents:number) => db.insert(schema.billingTransactions).values({userId:owner,type:'ads_earning',status:'completed',provider:'internal',reference:'earned-'+randomUUID(),amountUsdCents:cents});
  const provider = () => ({paymentDomain:()=> 'test',assertFundingConfiguration:jest.fn(),initializeTransaction:jest.fn(async (input:any)=>({reference:input.reference,authorization_url:'https://checkout.paystack.com/fixture',access_code:'fixture'}))});
  const service = (psp:any=provider()) => new WalletService(db,fx() as any,psp);
  async function intent(cents=500) {
    const [row]=await db.insert(schema.billingTransactions).values({userId:owner,type:'wallet_fund',status:'pending',provider:'paystack',reference:'fixture-'+randomUUID(),amountUsdCents:cents,amountNgnKobo:cents*100,exchangeRateId:rateId,metadata:JSON.stringify({fundingVersion:2,expectedEmail:'owner@example.test',saveCard:false})}).returning();return row;
  }
  const proof = (row:any) => ({reference:row.reference,status:'success',currency:'NGN',domain:'test',amount:row.amountNgnKobo,metadata:{transactionId:row.id,userId:owner},customer:{email:'owner@example.test'}});
  (process.env.PLAN0009_REDIS_URL ? test : test.skip)('real Redis OAuth codes enforce PKCE, scopes, atomic redemption, expiry and replica shutdown', async () => {
    const verifier = 'a'.repeat(64), challenge = createHash('sha256').update(verifier).digest('base64url');
    const registration = { clientId: 'public-fixture', name: 'Public fixture', redirectUris: JSON.stringify(['https://app.example.test/callback']), allowedScopes: 'openid profile email' };
    await db.insert(schema.oauthClients).values(registration);
    const request = { client_id: registration.clientId, redirect_uri: 'https://app.example.test/callback', response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', scope: 'openid' };
    const replicas = [new OAuthService(db, new JwtService()), new OAuthService(db, new JwtService())];
    try {
      for (const replica of replicas) {
        let ready = false;
        for (let attempt = 0; attempt < 30; attempt++) { if (await replica.pingRedis()) { ready = true; break; } await new Promise(done => setTimeout(done, 50)); }
        expect(ready).toBe(true);
      }
      await expect(replicas[0].validateAuthorization({ ...request, code_challenge_method: 'plain' })).rejects.toThrow('S256');
      await expect(replicas[0].validateAuthorization({ ...request, code_challenge: undefined })).rejects.toThrow('S256');
      await expect(replicas[0].validateAuthorization({ ...request, scope: 'openid billing:write' })).rejects.toThrow('scope');
      await expect(replicas[0].validateAuthorization({ ...request, redirect_uri: 'https://evil.example.test/callback' })).rejects.toThrow('redirect_uri');
      await expect(replicas[0].validateAuthorization({ ...request, response_type: 'token' })).rejects.toThrow('response_type');
      const code = await replicas[0].generateAuthCode(owner, request);
      await expect(replicas[1].exchangeCodeForTokens(code, request.client_id, request.redirect_uri, 'b'.repeat(64))).rejects.toThrow('Invalid or expired');
      const results = await Promise.allSettled(Array.from({ length: 8 }, (_, index) => replicas[index % 2].exchangeCodeForTokens(code, request.client_id, request.redirect_uri, verifier)));
      const winners = results.filter((result): result is PromiseFulfilledResult<any> => result.status === 'fulfilled');
      expect(winners).toHaveLength(1);
      expect(winners[0].value).toMatchObject({ scope: 'openid', expiresIn: 300, token_type: 'Bearer' });
      expect(winners[0].value.refreshToken).toBeUndefined();
      const token = winners[0].value.accessToken;
      expect(new JwtService().decode(token)).toMatchObject({ type: 'oauth_access', aud: request.client_id, scope: 'openid' });
      expect(await replicas[1].getUserInfo('Bearer ' + token)).toEqual({ sub: owner });
      expect((await pool.query('select count(*)::int count from apps')).rows[0].count).toBe(0);
      expect((await pool.query('select count(*)::int count from refresh_tokens')).rows[0].count).toBe(0);
      const fullCode = await replicas[0].generateAuthCode(owner, { ...request, scope: 'openid profile email' });
      const full = await replicas[1].exchangeCodeForTokens(fullCode, request.client_id, request.redirect_uri, verifier);
      expect(await replicas[0].getUserInfo('Bearer ' + full.accessToken)).toEqual({ sub: owner, email: 'owner@example.test', email_verified: true, locale: 'en' });
      await pool.query("update users set status='SUSPENDED' where id=$1", [owner]);
      await expect(replicas[0].getUserInfo('Bearer ' + full.accessToken)).rejects.toThrow('Account');
      await pool.query("update users set status='ACTIVE' where id=$1", [owner]);
      const expired = await replicas[0].generateAuthCode(owner, request);
      await new Promise(done => setTimeout(done, 2200));
      await expect(replicas[1].exchangeCodeForTokens(expired, request.client_id, request.redirect_uri, verifier)).rejects.toThrow('expired');
      await pool.query("update oauth_clients set is_active=false where client_id=$1", [request.client_id]);
      await expect(replicas[0].getUserInfo('Bearer ' + token)).rejects.toThrow('no longer available');
    } finally { await Promise.all(replicas.map(replica => replica.onModuleDestroy())); }
    expect(await replicas[0].pingRedis()).toBe(false);
  }, 20000);
  (process.env.PLAN0009_REDIS_URL ? test : test.skip)('real Redis OAuth confidential clients require their secret and PKCE before redemption', async () => {
    const secret = 'isolated-client-secret', verifier = 'c'.repeat(64);
    await db.insert(schema.oauthClients).values({ clientId: 'confidential-fixture', name: 'Confidential fixture', redirectUris: JSON.stringify(['https://app.example.test/callback']), clientSecretHash: await argon2.hash(secret) });
    const replica = new OAuthService(db, new JwtService());
    try {
      for (let attempt = 0; attempt < 30 && !await replica.pingRedis(); attempt++) await new Promise(done => setTimeout(done, 50));
      const request = { client_id: 'confidential-fixture', redirect_uri: 'https://app.example.test/callback', response_type: 'code', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', scope: 'openid email' };
      const code = await replica.generateAuthCode(owner, request);
      await expect(replica.exchangeCodeForTokens(code, request.client_id, request.redirect_uri, verifier)).rejects.toThrow('Client authentication');
      await expect(replica.exchangeCodeForTokens(code, request.client_id, request.redirect_uri, verifier, 'wrong')).rejects.toThrow('Client authentication');
      expect(await replica.exchangeCodeForTokens(code, request.client_id, request.redirect_uri, verifier, secret)).toMatchObject({ scope: 'openid email' });
    } finally { await replica.onModuleDestroy(); }
  }, 20000);
  (process.env.PLAN0009_PROVIDER_ENV ? test : test.skip)('real Paystack TEST hosted funding and subscription checkout with a saved-card renewal', async () => {
    const { parse } = require('dotenv');
    const config = parse(readFileSync(process.env.PLAN0009_PROVIDER_ENV!));
    if (!/^sk_test_[a-zA-Z0-9]+$/.test(config.PAYSTACK_SECRET_KEY || '') || !/^pk_test_[a-zA-Z0-9]+$/.test(config.PAYSTACK_PUBLIC_KEY || '')) throw Error('TEST-only provider keys required');
    const originalKey = process.env.PAYSTACK_SECRET_KEY, originalUrl = process.env.BILLING_WEB_URL;
    process.env.PAYSTACK_SECRET_KEY = config.PAYSTACK_SECRET_KEY;
    process.env.BILLING_WEB_URL = 'http://127.0.0.1:3019/';
    const psp = new PaystackService();
    expect(psp.paymentDomain()).toBe('test');
    let checkout = '', phase = 'funding';
    const server = createServer((request, response) => {
      response.setHeader('Cache-Control', 'no-store');
      if (request.url === '/' && checkout) { response.writeHead(302, { Location: checkout }); response.end(); }
      else { response.writeHead(200, { 'Content-Type': 'text/plain' }); response.end(`PLAN-0009 TEST ${phase}: provider return received. Verification runs independently against Paystack. No production account is used.`); }
    });
    await new Promise<void>((done, reject) => { server.once('error', reject); server.listen(3019, '127.0.0.1', done); });
    const waitPaid = async (reference: string) => {
      for (let attempt = 0; attempt < 150; attempt++) {
        const verified = await psp.verifyTransaction(reference);
        if (verified.status === 'success') return verified;
        await new Promise(done => setTimeout(done, 2000));
      }
      throw Error('TEST checkout was not completed within the acceptance window');
    };
    try {
      const wallet = new WalletService(db, fx() as any, psp);
      await pool.query('update users set email=$1 where id=$2', ['plan0009@example.com', owner]);
      const initialized = await wallet.initializeFunding({ userId: owner, userEmail: 'plan0009@example.com', requestId: randomUUID(), amountUsd: 5, saveCard: true });
      checkout = initialized.authorizationUrl!;
      console.log('PLAN-0009 TEST funding checkout ready: http://127.0.0.1:3019/');
      const funding = await waitPaid(initialized.reference);
      await Promise.all([wallet.verifyFunding(initialized.reference, owner), wallet.completeSuccessfulFunding(funding.metadata.transactionId, funding)]);
      expect((await pool.query('select balance_usd_cents from billing_wallets where user_id=$1', [owner])).rows[0].balance_usd_cents).toBe(500);
      const card = (await pool.query('select id from billing_saved_cards where user_id=$1', [owner])).rows[0];
      expect(card).toBeDefined();
      const payments = new SubscriptionPaymentsService(db, fx() as any, psp);
      const subscription = await payments.initialize({ userId: owner, requestId: randomUUID(), appSlug: 'chat', planId: 'chat_pro', interval: 'monthly' });
      phase = 'subscription'; checkout = subscription.checkoutUrl!;
      console.log('PLAN-0009 TEST subscription checkout ready: reopen http://127.0.0.1:3019/');
      const paid = await waitPaid(subscription.reference);
      await Promise.all([payments.complete(subscription.reference, paid), payments.recoverReference(owner, subscription.reference)]);
      const sub = (await pool.query('select * from billing_subscriptions')).rows[0];
      await payments.consent(owner, sub.id, { requestId: randomUUID(), savedCardId: card.id, maxNgnKobo: 1_000_000, expectedPeriodEnd: sub.current_period_end.toISOString() });
      // Advance the isolated entitlement fixture, not the provider clock or production data.
      const end = new Date(Date.now() - 1000), start = new Date(end.getTime() - 30 * 86400_000);
      await pool.query('update billing_subscriptions set current_period_start=$1,current_period_end=$2,next_billing_date=$2 where id=$3', [start, end, sub.id]);
      const receipt = (await pool.query('select id,metadata from billing_transactions where reference=$1', [subscription.reference])).rows[0];
      const metadata = JSON.parse(receipt.metadata); metadata.completion = { periodStart: start.toISOString(), periodEnd: end.toISOString() };
      await pool.query('update billing_transactions set metadata=$1 where id=$2', [JSON.stringify(metadata), receipt.id]);
      await payments.renew(sub.id);
      const renewal = (await pool.query("select reference from billing_transactions where type='subscription_renewal'")).rows[0];
      await waitPaid(renewal.reference);
      await Promise.all([payments.recoverReference(owner, renewal.reference), payments.recoverReference(owner, renewal.reference)]);
      expect((await payments.entitlement(owner, 'chat')).entitled).toBe(true);
      expect((await pool.query("select count(*)::int count from billing_transactions where type='subscription_renewal' and status='completed'")).rows[0].count).toBe(1);
      expect((await pool.query('select balance_usd_cents from billing_wallets where user_id=$1', [owner])).rows[0].balance_usd_cents).toBe(500);
      console.log('PASS: real Paystack TEST hosted funding, saved-card storage, subscription activation and one recovered authorization renewal. Actual external webhook delivery is a separate gate.');
    } finally {
      await new Promise<void>(done => server.close(() => done()));
      if (originalKey === undefined) delete process.env.PAYSTACK_SECRET_KEY; else process.env.PAYSTACK_SECRET_KEY = originalKey;
      if (originalUrl === undefined) delete process.env.BILLING_WEB_URL; else process.env.BILLING_WEB_URL = originalUrl;
    }
  }, 660000);
  (process.env.PLAN0009_PROVIDER_ENV ? test : test.skip)('real Paystack TEST transfer binds the verified recipient and quoted net payout and dispatches once', async () => {
    const config = require('dotenv').parse(readFileSync(process.env.PLAN0009_PROVIDER_ENV!));
    if (!/^sk_test_[a-zA-Z0-9]+$/.test(config.PAYSTACK_SECRET_KEY || '')) throw Error('TEST-only provider key required');
    const previous = process.env.PAYSTACK_SECRET_KEY; process.env.PAYSTACK_SECRET_KEY = config.PAYSTACK_SECRET_KEY;
    try {
      const psp = new PaystackService(); expect(psp.paymentDomain()).toBe('test');
      // The disposable ledger can disappear while a provider request still awaits OTP.
      // Never create a replacement payout until earlier TEST requests are resolved.
      let historyComplete = false;
      for (let page = 1; page <= 10; page++) {
        const response = await fetch(`https://api.paystack.co/transfer?perPage=100&page=${page}`, {
          headers: { Authorization: `Bearer ${config.PAYSTACK_SECRET_KEY}` }, signal: AbortSignal.timeout(10000), redirect: 'error',
        });
        const history = await response.json() as any;
        if (!response.ok || history.status !== true || !Array.isArray(history.data)) throw Error('Cannot establish prior TEST transfer state; no new payout created');
        for (const transfer of history.data) {
          if (transfer.domain !== 'test') throw Error('Unexpected provider domain; no new payout created');
          if (String(transfer.reference).startsWith('wd_') && transfer.reason === 'CrimFig Withdrawal' &&
            !['success', 'failed', 'reversed', 'abandoned', 'rejected'].includes(transfer.status)) {
            throw Error(`Earlier TEST payout remains unresolved: ${transfer.reference}. Recover that request before starting another acceptance run.`);
          }
        }
        if (history.data.length < 100) { historyComplete = true; break; }
      }
      if (!historyComplete) throw Error('TEST transfer history exceeded audit bound; no new payout created');
      const resolved = await psp.resolveAccount('0000000000', '057');
      expect(resolved.account_number).toBe('0000000000'); expect(resolved.account_name).toBeTruthy();
      const recipient = await psp.createTransferRecipient({ name: resolved.account_name, accountNumber: resolved.account_number, bankCode: '057' });
      expect(recipient.recipient_code).toMatch(/^RCP_/);
      const [bank] = await db.insert(schema.billingBankAccounts).values({ userId: owner, bankName: 'Paystack TEST Zenith', bankCode: '057',
        accountNumber: resolved.account_number, accountName: resolved.account_name, isVerified: true, recipientCode: recipient.recipient_code }).returning();
      await sellAt100();
      await db.insert(schema.billingWallets).values({ userId: owner, balanceUsdCents: 1500 }); // Disposable ledger fixture, no real-money balance.
      await earned(1500);
      const ledger = new WithdrawalLedgerService(db, psp, realRates());
      const requestId = randomUUID(), quote = await ledger.quote(owner, requestId, bank.id, 500);
      const reserved = await ledger.reserve(owner, requestId, bank.id, 500, quote.quoteId);
      const sends = jest.spyOn(psp, 'initiateTransfer');
      const dispatcher = new WithdrawalDispatchService(ledger, psp);
      await Promise.all(Array.from({ length: 3 }, () => dispatcher.dispatch(owner, reserved.reference)));
      let result, approvalAnnounced = false;
      for (let attempt = 0; attempt < 120; attempt++) {
        result = await dispatcher.recover(owner, reserved.reference);
        if (result.status === 'completed') break;
        if (result.confirmation === 'operator_approval_required' && !approvalAnnounced) {
          console.log(`Paystack TEST operator approval needed: reference=${reserved.reference} netNGN=${(quote.netKobo / 100).toFixed(2)}. Approve this exact TEST transfer in Paystack; do not disable OTP.`);
          approvalAnnounced = true;
        }
        await new Promise(done => setTimeout(done, 3000));
      }
      expect(result?.status).toBe('completed'); expect(sends).toHaveBeenCalledTimes(1);
      expect(sends.mock.calls[0][0]).toMatchObject({ amountKobo: quote.netKobo, recipientCode: recipient.recipient_code, reference: reserved.reference });
      await Promise.all([dispatcher.recover(owner, reserved.reference), dispatcher.recover(owner, reserved.reference)]);
      expect((await pool.query('select balance_usd_cents,locked_usd_cents from billing_wallets where user_id=$1', [owner])).rows[0]).toEqual({ balance_usd_cents: 1000, locked_usd_cents: 0 });
      expect(sends).toHaveBeenCalledTimes(1);
      console.log('PASS: real Paystack TEST recipient resolution, net-payout transfer and GET recovery completed once. Paystack TEST transfers only return success; failure/reversal logic uses separately labelled signed fixtures.');
    } finally { if (previous === undefined) delete process.env.PAYSTACK_SECRET_KEY; else process.env.PAYSTACK_SECRET_KEY = previous; }
  }, 420000);
  test.each(['before-commit', 'after-commit'])('OS process termination and service restart preserve funding exactly once: %s', async phase => {
    const row = await intent();
    if (phase === 'before-commit') {
      await pool.query("create function pause_crash_receipt() returns trigger language plpgsql as $$ begin perform pg_sleep(20); return new; end $$");
      await pool.query('create trigger pause_crash_receipt before update on billing_transactions for each row execute function pause_crash_receipt()');
    }
    const child = spawn(process.execPath, [resolve(__dirname, '../../../scripts/plan0009-funding-crash-child.cjs')], {
      env: { ...process.env }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
    });
    const exited = new Promise<void>(done => child.once('exit', () => done()));
    const ready = new Promise<void>((done, reject) => {
      child.on('message', (message: any) => { if (message.ready) done(); });
      child.once('exit', () => reject(Error('Crash fixture child stopped before it was ready')));
    });
    const committed = new Promise<void>((done, reject) => {
      child.on('message', (message: any) => { if (message.committed) done(); if (message.failed) reject(Error('Crash fixture child failed')); });
      child.once('error', reject);
    });
    // A pre-commit child is killed before it can acknowledge. Observe errors without
    // treating absence of an acknowledgement as successful completion.
    void committed.catch(() => {});
    try {
      // Loading the source can be slow on a busy computer; the limits below time only the payment.
      await ready;
      child.send!({ transactionId: row.id, proof: proof(row) });
      if (phase === 'before-commit') {
        let paused = false;
        for (let attempt = 0; attempt < 100; attempt++) {
          const activity = await pool.query("select 1 from pg_stat_activity where application_name='plan0009-funding-crash-child' and wait_event='PgSleep'");
          if (activity.rowCount) { paused = true; break; }
          await new Promise(done => setTimeout(done, 50));
        }
        expect(paused).toBe(true);
      } else {
        await Promise.race([committed, new Promise((_, reject) => setTimeout(() => reject(Error('Child commit timed out')), 6000))]);
      }
    } finally {
      child.kill('SIGKILL');
      await exited;
      if (phase === 'before-commit') {
        await pool.query('drop trigger pause_crash_receipt on billing_transactions');
        await pool.query('drop function pause_crash_receipt()');
      }
    }
    const stored = (await pool.query('select status from billing_transactions where id=$1', [row.id])).rows[0];
    expect(stored.status).toBe(phase === 'before-commit' ? 'pending' : 'completed');
    if (phase === 'before-commit') expect((await pool.query('select count(*)::int count from billing_wallets')).rows[0].count).toBe(0);
    await Promise.all([service().completeSuccessfulFunding(row.id, proof(row)), service().completeSuccessfulFunding(row.id, proof(row))]);
    expect((await pool.query('select balance_usd_cents,version from billing_wallets')).rows).toEqual([{ balance_usd_cents: 500, version: 1 }]);
  }, 90000);
  test('subscription checkout race initializes once and webhook/recovery completion grants one paid period', async () => {
    const psp: any = provider();
    const payments = () => new SubscriptionPaymentsService(db, fx() as any, psp);
    const input = { userId: owner, requestId: randomUUID(), appSlug: 'chat', planId: 'chat_pro', interval: 'monthly' as const };
    const results = await Promise.all(Array.from({length: 4}, () => payments().initialize(input)));
    expect(psp.initializeTransaction).toHaveBeenCalledTimes(1);
    expect(new Set(results.map(row => row.reference)).size).toBe(1);
    const row = (await pool.query("select * from billing_transactions where type='subscription_charge'")).rows[0];
    const data = { reference: row.reference, status: 'success', currency: 'NGN', domain: 'test', amount: row.amount_ngn_kobo,
      customer: { email: 'owner@example.test' }, metadata: { userId: owner, transactionId: row.id } };
    psp.verifyTransaction = async () => data;
    await Promise.all([payments().complete(row.reference, data), payments().recover(owner, input.requestId), payments().complete(row.reference, data)]);
    expect((await pool.query('select count(*)::int count from billing_subscriptions')).rows[0].count).toBe(1);
    expect((await payments().entitlement(owner, 'chat')).entitled).toBe(true);
    expect((await pool.query('select count(*)::int count from billing_wallets')).rows[0].count).toBe(0);
    await expect(payments().initialize({ ...input, requestId: randomUUID() })).rejects.toThrow('existing paid period');
    await expect(payments().initialize({ ...input, planId: 'chat_business' })).rejects.toThrow('already bound');
    expect(psp.initializeTransaction).toHaveBeenCalledTimes(1);
    expect((await pool.query('select cancel_at_period_end from billing_subscriptions')).rows[0].cancel_at_period_end).toBe(true);
  }, 30000);
  test('a plan that is not for sale takes no new payment, but an earlier payment can still finish', async () => {
    const psp: any = provider(); const svc = new SubscriptionPaymentsService(db, fx() as any, psp);
    const started = { userId: owner, requestId: randomUUID(), appSlug: 'chat', planId: 'chat_pro', interval: 'monthly' as const };
    const first = await svc.initialize(started);
    for (const plan of APP_PLANS.chat) plan.available = false;
    await expect(svc.initialize({ ...started, requestId: randomUUID() })).rejects.toThrow('not for sale');
    expect((await pool.query("select count(*)::int count from billing_transactions where type='subscription_charge'")).rows[0].count).toBe(1);
    expect(psp.initializeTransaction).toHaveBeenCalledTimes(1);
    expect((await svc.initialize(started)).reference).toBe(first.reference);
    const row = (await pool.query('select * from billing_transactions where reference=$1', [first.reference])).rows[0];
    await svc.complete(row.reference, { reference: row.reference, status: 'success', currency: 'NGN', domain: 'test', amount: row.amount_ngn_kobo,
      customer: { email: 'owner@example.test' }, metadata: { userId: owner, transactionId: row.id } });
    expect((await svc.entitlement(owner, 'chat')).entitled).toBe(true);
  });
  test('ambiguous subscription checkout is not resent by another service instance', async () => {
    const psp: any = provider(); psp.initializeTransaction.mockRejectedValue(Error('ack lost'));
    const input = { userId: owner, requestId: randomUUID(), appSlug: 'chat', planId: 'chat_pro', interval: 'annual' as const };
    await expect(new SubscriptionPaymentsService(db,fx() as any,psp).initialize(input)).rejects.toThrow('unconfirmed');
    const recovered = await new SubscriptionPaymentsService(db,fx() as any,psp).initialize(input);
    expect(recovered.checkoutUrl).toBeNull(); expect(recovered.status).toBe('pending');
    expect(psp.initializeTransaction).toHaveBeenCalledTimes(1);
    await expect(new SubscriptionPaymentsService(db,fx() as any,psp).initialize({...input,requestId:randomUUID()})).rejects.toThrow('Recover');
  });
  test('subscription receipt failure rolls activation back and bad provider proof cannot activate', async () => {
    const psp: any = provider(); const svc = new SubscriptionPaymentsService(db,fx() as any,psp);
    await svc.initialize({userId:owner,requestId:randomUUID(),appSlug:'chat',planId:'chat_pro',interval:'monthly'});
    const row=(await pool.query("select * from billing_transactions where type='subscription_charge'")).rows[0];
    const data={reference:row.reference,status:'success',currency:'NGN',domain:'test',amount:row.amount_ngn_kobo,
      customer:{email:'owner@example.test'},metadata:{userId:owner,transactionId:row.id}};
    for(const changed of [{amount:1},{domain:'live'},{customer:{email:'foreign@example.test'}},{metadata:{userId:randomUUID(),transactionId:row.id}}]) {
      await expect(svc.complete(row.reference,{...data,...changed})).rejects.toThrow('does not match');
    }
    await pool.query("create function reject_sub_receipt() returns trigger language plpgsql as $$ begin if new.status='completed' then raise exception 'injected receipt failure'; end if; return new; end $$");
    await pool.query('create trigger fail_sub_receipt before update on billing_transactions for each row execute function reject_sub_receipt()');
    try { await expect(svc.complete(row.reference,data)).rejects.toThrow(); expect((await pool.query('select count(*)::int count from billing_subscriptions')).rows[0].count).toBe(0); }
    finally {await pool.query('drop trigger fail_sub_receipt on billing_transactions');await pool.query('drop function reject_sub_receipt()');}
    await svc.complete(row.reference,data);expect((await svc.entitlement(owner,'chat')).entitled).toBe(true);
  });
  async function renewableSubscription(psp: any, maximum = 100000) {
    const svc = new SubscriptionPaymentsService(db,fx() as any,psp);
    const input={userId:owner,requestId:randomUUID(),appSlug:'chat',planId:'chat_pro',interval:'monthly' as const};
    const initial=await svc.initialize(input);
    const row=(await pool.query('select * from billing_transactions where reference=$1',[initial.reference])).rows[0];
    await svc.complete(row.reference,{reference:row.reference,status:'success',currency:'NGN',domain:'test',amount:row.amount_ngn_kobo,
      customer:{email:'owner@example.test'},metadata:{userId:owner,transactionId:row.id}});
    const sub=(await pool.query('select * from billing_subscriptions')).rows[0];
    const card=randomUUID();await pool.query("insert into billing_saved_cards(id,user_id,provider,provider_token,last4,exp_month,exp_year,billing_email) values($1,$2,'paystack','AUTH_fixture','4242','12','2099','owner@example.test')",[card,owner]);
    const consent={requestId:randomUUID(),savedCardId:card,maxNgnKobo:maximum,expectedPeriodEnd:sub.current_period_end.toISOString()};
    await svc.consent(owner,sub.id,consent);
    // Advance only this synthetic paid generation; preserve its receipt-to-period equality.
    const end=new Date(Date.now()-1000),start=new Date(end.getTime()-30*86400000);
    await pool.query('update billing_subscriptions set current_period_start=$1,current_period_end=$2,next_billing_date=$2 where id=$3',[start,end,sub.id]);
    const metadata=JSON.parse(row.metadata);metadata.completion={periodStart:start.toISOString(),periodEnd:end.toISOString()};
    const receipt=(await pool.query('select metadata from billing_transactions where id=$1',[row.id])).rows[0];
    const current=JSON.parse(receipt.metadata);current.completion=metadata.completion;
    await pool.query('update billing_transactions set metadata=$1 where id=$2',[JSON.stringify(current),row.id]);
    psp.verifyTransaction=jest.fn(async(reference:string)=>{
      const payment=(await pool.query('select * from billing_transactions where reference=$1',[reference])).rows[0];
      return {reference,status:'success',currency:'NGN',domain:'test',amount:payment.amount_ngn_kobo,customer:{email:'owner@example.test'},metadata:{userId:owner,transactionId:payment.id}};
    });
    psp.chargeAuthorization=jest.fn(async()=>({status:'pending'}));
    return {svc,sub,consent};
  }
  test('recurring charge races dispatch once and grant one new paid generation',async()=>{
    const psp:any=provider();const {svc,sub}=await renewableSubscription(psp);
    await Promise.all(Array.from({length:5},()=>svc.renew(sub.id)));
    expect(psp.chargeAuthorization).toHaveBeenCalledTimes(1);
    expect((await pool.query("select count(*)::int count from billing_transactions where type='subscription_renewal'")).rows[0].count).toBe(1);
    expect((await svc.entitlement(owner,'chat')).entitled).toBe(true);
    expect(await svc.renew(sub.id)).toEqual({status:'not_due'});
  });
  test('concurrent renewal worker replicas use one durable provider charge and recover the entitlement', async () => {
    const psp: any = provider(); const { svc } = await renewableSubscription(psp);
    const workers = Array.from({ length: 3 }, () => new SubscriptionRenewalWorker(db, svc));
    await Promise.all(workers.map(worker => worker.run()));
    await Promise.all(workers.map(worker => worker.run()));
    expect(psp.chargeAuthorization).toHaveBeenCalledTimes(1);
    expect((await svc.entitlement(owner, 'chat')).entitled).toBe(true);
    expect((await pool.query("select count(*)::int count from billing_transactions where type='subscription_renewal'")).rows[0].count).toBe(1);
    workers.forEach(worker => worker.onModuleDestroy());
  });
  test('renewal worker scans at most 50 pending records per cycle and advances its cursor', async () => {
    await db.insert(schema.billingTransactions).values(Array.from({ length: 101 }, () => ({ userId: owner, type: 'subscription_renewal' as const,
      provider: 'paystack' as const, status: 'pending' as const, reference: 'bounded-' + randomUUID(), amountUsdCents: 500 })));
    const payments: any = { recoverReference: jest.fn(async () => ({})), renew: jest.fn() };
    const worker = new SubscriptionRenewalWorker(db, payments);
    await worker.run(); expect(payments.recoverReference).toHaveBeenCalledTimes(50);
    await worker.run(); expect(payments.recoverReference).toHaveBeenCalledTimes(100);
    await worker.run(); expect(payments.recoverReference).toHaveBeenCalledTimes(101);
    expect(new Set(payments.recoverReference.mock.calls.map((call: any[]) => call[1])).size).toBe(101);
    expect(payments.renew).not.toHaveBeenCalled(); worker.onModuleDestroy();
  });
  test('renewal respects owner FX ceiling and cancellation before dispatch',async()=>{
    const psp:any=provider();const {svc,sub}=await renewableSubscription(psp,100);
    await expect(svc.renew(sub.id)).rejects.toThrow('agreed charge limit');
    expect(psp.chargeAuthorization).not.toHaveBeenCalled();
    await svc.cancel(owner,sub.id);expect(await svc.renew(sub.id)).toEqual({status:'not_due'});
    expect((await svc.entitlement(owner,'chat')).entitled).toBe(false);
  });
  test('lost renewal response is recovered without charging again, including cancellation after dispatch',async()=>{
    const psp:any=provider();const {svc,sub}=await renewableSubscription(psp);
    psp.chargeAuthorization.mockRejectedValue(Error('ack lost'));
    await expect(svc.renew(sub.id)).rejects.toThrow('unconfirmed');
    const row=(await pool.query("select * from billing_transactions where type='subscription_renewal'")).rows[0];
    await svc.cancel(owner,sub.id);
    await svc.recoverReference(owner,row.reference);
    await svc.recoverReference(owner,row.reference);
    expect(psp.chargeAuthorization).toHaveBeenCalledTimes(1);
    expect((await pool.query('select cancel_at_period_end from billing_subscriptions')).rows[0].cancel_at_period_end).toBe(true);
    expect((await svc.entitlement(owner,'chat')).entitled).toBe(true);
    await expect(svc.recoverReference(randomUUID(),row.reference)).rejects.toThrow('not found');
  });
  async function settlementFixture(price = 100_000_000n, model = 'cpc', reserve = true) {
    const submissionId = randomUUID();
    const [campaign] = await db.insert(schema.adsCampaigns).values({advertiserId:owner,title:'Versioned settlement fixture',budgetUsdCents:1000,
      remainingBudgetUsdCents:1000,status:'paused',moderationStatus:'approved',pricingVersion:2,pricingModel:model,
      contentRevision:1,approvedRevision:1,currentSubmissionId:submissionId,approvedSubmissionId:submissionId}).returning();
    await db.insert(schema.billingWallets).values({userId:owner,balanceUsdCents:2000});
    if (reserve) await new CampaignEscrowService(db).change(owner,campaign.id,'reserve',undefined,'active');
    const publisher=randomUUID();await pool.query("insert into users(id,email,status) values($1,'publisher@example.test','ACTIVE')",[publisher]);
    const [promoter]=await db.insert(schema.adsPromoters).values({userId:publisher,type:'INDIVIDUAL'}).returning();
    const [stack]=await db.insert(schema.adsCreativeStacks).values({campaignId:campaign.id,name:'Ad Stack #1',position:1}).returning();
    const [creative]=await db.insert(schema.adsCreatives).values({campaignId:campaign.id,adStackId:stack.id,headline:'Reviewed',destinationUrl:'https://example.test',status:'active',reviewStatus:'approved'}).returning();
    const [placement]=await db.insert(schema.adsPlacements).values({campaignId:campaign.id,creativeId:creative.id,promoterId:promoter.id,placementToken:randomUUID()}).returning();
    const add=async(version=2, cpcVisitorKey?: string)=>{
      const [serve]=await db.insert(schema.adsServes).values({campaignId:campaign.id,creativeId:creative.id,promoterId:promoter.id,
        placementId:placement.id,slotHandle:'fixture',pricingModel:model,pricingVersion:2,billingPriceNanos:price,cpcVisitorKey}).returning();
      const [event]=await db.insert(schema.adsInteractions).values({placementId:placement.id,promoterId:promoter.id,serveId:serve.id,
        type:model==='cpm'?'viewable_impression':'click',verificationVersion:version,isValid:true}).returning();
      await pool.query('select pg_sleep(0.01)'); // Closed test period, avoiding JS millisecond/PG microsecond boundary ambiguity.
      return {serve,event};
    };
    return {campaign,publisher,promoter,creative,placement,add,svc:new AdSettlementService(db)};
  }
  test('ad feedback saves a signed serve rating and summarizes it without financial writes', async () => {
    const fixture = await settlementFixture(undefined, 'cpc', false);
    const { serve } = await fixture.add();
    const verification = { verifyToken: jest.fn(() => ({ servedId: serve.id })) };
    const delivery = new DeliveryService(db, verification as any, {} as any, {} as any);
    const eventId = randomUUID();
    await delivery.recordAdvertRating({ impToken: 'fixture', eventId, rating: 'love' });
    await delivery.recordAdvertRating({ impToken: 'fixture', eventId, rating: 'love' });
    await delivery.recordAdvertRating({ impToken: 'fixture', eventId: randomUUID(), rating: 'like' });
    const report = new AdminPerformanceController(db);
    const query = { to: new Date(Date.now() + 1000).toISOString() };
    await expect(report.feedback({ ...query, creativeId: 'invalid' })).rejects.toThrow('Invalid creativeId');
    await expect(report.feedback(query)).resolves.toMatchObject({ data: [
      { id: fixture.creative.id, title: 'Reviewed', total: 1, love: 0, like: 1, dislike: 0 },
    ] });
    await expect(report.feedback({ ...query, creativeId: fixture.creative.id }))
      .resolves.toMatchObject({ data: [{ rating: 'like' }] });
    expect((await pool.query('select id from billing_transactions')).rows).toEqual([]);
  });

  test('PLAN0104 expired click opportunities release only when no timely payable event is pending', async () => {
    const fixture = await settlementFixture();
    const timely = await fixture.add();
    const late = await fixture.add();
    const now = Date.now();
    const eventDeadline = new Date(now - 60000);
    await db.update(schema.adsInteractions).set({
      createdAt: new Date(now - 120000), financialEligibility: 'pending',
    }).where(eq(schema.adsInteractions.id, timely.event.id));
    await db.update(schema.adsInteractions).set({
      createdAt: new Date(now - 30000), financialEligibility: 'pending',
    }).where(eq(schema.adsInteractions.id, late.event.id));

    async function reserve(state: 'HELD' | 'ISSUED', serveId?: string) {
      const [reservation] = await db.insert(schema.adsOpportunityReservations).values({
        campaignId: fixture.campaign.id, opportunityId: randomUUID(), state, serveId,
        pricingModel: 'cpc', eventDeadline, expiresAt: new Date(now - 1000),
      }).returning();
      return reservation.id;
    }
    const abandoned = await reserve('HELD');
    const timelyId = await reserve('ISSUED', timely.serve.id);
    const lateId = await reserve('ISSUED', late.serve.id);
    const authority = new AdOpportunityService(db);
    await Promise.all([authority.reconcile([fixture.campaign.id]), authority.reconcile([fixture.campaign.id])]);
    const { rows } = await pool.query(
      'select id, state, release_reason from ads_opportunity_reservations where campaign_id = $1',
      [fixture.campaign.id],
    );
    const states = Object.fromEntries(rows.map(row => [row.id, [row.state, row.release_reason]]));
    expect(states).toEqual({
      [abandoned]: ['EXPIRED', 'PAYABLE_WINDOW_CLOSED'],
      [lateId]: ['EXPIRED', 'PAYABLE_WINDOW_CLOSED'],
      [timelyId]: ['ISSUED', null],
    });
    const { rows: claims } = await pool.query('select id from ads_settlement_claims');
    expect(claims).toEqual([]);
  });

  test('PLAN0103 network and legacy attribution survives real HTTP without cross-owner or invalid metrics', async () => {
    const f = await settlementFixture(100_000_000n, 'cpc', false);
    const foreign = randomUUID();
    await pool.query("insert into users(id,email,status) values($1,'foreign@example.test','ACTIVE')", [foreign]);
    const [other] = await db.insert(schema.adsCampaigns).values({advertiserId:foreign,title:'Other',budgetUsdCents:1000,remainingBudgetUsdCents:1000}).returning();
    const makeServe = async (values: any = {}) => (await db.insert(schema.adsServes).values({campaignId:f.campaign.id,creativeId:f.creative.id,promoterId:f.promoter.id,slotHandle:'network',...values}).returning())[0];
    const event = async (serve: any, values: any = {}) => db.insert(schema.adsInteractions).values({promoterId:f.promoter.id,serveId:serve.id,type:'impression',source:'embed',isValid:true,...values});
    // Rejected attribution paths first: no fallback from an unknown or non-paid serve.
    await event({id:randomUUID()}, {placementId:f.placement.id});
    await event(await makeServe({inventoryClass:'house'}), {placementId:f.placement.id});
    await event(await makeServe({inventoryClass:'shadow',deliveryMode:'shadow'}));
    await event(await makeServe({campaignId:other.id}), {placementId:f.placement.id});
    await event(await makeServe(), {isValid:false});
    await event(await makeServe(), {createdAt:new Date(Date.now()-100*86400000)});
    await event(await makeServe(), {createdAt:new Date(Date.now()+86400000)});
    // Valid network events plus legacy placement-only events, without counting render/viewability twice.
    const network = await makeServe();
    for (const type of ['impression','click','hover','touch','render','viewable_impression']) await event(network,{type});
    await db.insert(schema.adsInteractions).values({placementId:f.placement.id,promoterId:f.promoter.id,type:'impression',source:'embed',isValid:true});
    await event(await makeServe({campaignId:other.id}));
    @Module({controllers:[AnalyticsController,CampaignsController],providers:[
      {provide:AnalyticsService,useValue:new AnalyticsService(db)}, {provide:PromotersService,useValue:{}},
      {provide:CampaignsService,useValue:new CampaignsService(db,{} as any,{} as any)},
    ]}) class MetricsFixture {}
    const jwt = new JwtService({secret:'plan0103-isolated-signing-key'});
    const app = await NestFactory.create(MetricsFixture,{logger:false});
    app.setGlobalPrefix('api/v1');
    app.useGlobalGuards(new AdsAccessGuard(jwt,new Reflector(),db,{rolesFor:()=>[]} as any));
    await app.listen(0,'127.0.0.1');
    const get = async (route:string,actor=owner,auth=true) => {
      const token=jwt.sign({sub:actor,email:'fixture@example.test',type:'access'},{expiresIn:'2m'});
      const response=await fetch((await app.getUrl())+'/api/v1/'+route,{headers:auth?{Authorization:'Bearer '+token}:{},signal:AbortSignal.timeout(5000)});
      return {status:response.status,body:await response.json() as any};
    };
    try {
      expect((await get('analytics/dashboard/summary',owner,false)).status).toBe(401);
      const summary=await get('analytics/dashboard/summary?period=30d');
      expect(summary.status).toBe(200);
      expect(summary.body.data.performance).toMatchObject({impressions:2,clicks:1,hovers:1,touches:1});
      const timeseries=(await get('analytics/dashboard/timeseries?period=30d')).body.data;
      expect(timeseries.reduce((sum:number,r:any)=>sum+r.impressions,0)).toBe(2);
      expect(timeseries.reduce((sum:number,r:any)=>sum+r.spendUsd,0)).toBe(0);
      const channels=(await get('analytics/dashboard/channel-breakdown?period=30d')).body.data;
      expect(channels[0]).toMatchObject({impressions:2,clicks:1,percentage:100});
      expect(channels[1].percentage).toBe(0);
      const campaigns=(await get('campaigns/page')).body.data.items;
      // Lifetime campaign list includes the old and future records; dashboard is period-bound.
      expect(campaigns[0]).toMatchObject({id:f.campaign.id,impressionsCount:4,clicksCount:1,hoversCount:1,touchesCount:1});
      const ts = require('typescript');
      const exports: any = {};
      const consumerSource = readFileSync(resolve(__dirname,'../../../../frontend/web/ads/src/lib/campaigns-api.ts'),'utf8');
      require('vm').runInNewContext(ts.transpileModule(consumerSource,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText,{exports,require:()=>({})});
      expect(exports.campaignView(campaigns[0])).toMatchObject({metricsLoaded:true,impressions:4,clicks:1,hovers:1,touches:1});
      const outsider=(await get('analytics/dashboard/summary',foreign)).body.data;
      expect(outsider.performance.impressions).toBe(1);
      expect((await get('campaigns/page',foreign)).body.data.items[0]).toMatchObject({id:other.id,impressionsCount:1});
      // A real completed internal debit determines spend; failed/foreign receipts do not.
      await db.insert(schema.billingTransactions).values([
        {userId:owner,type:'ads_spend',provider:'internal',status:'completed',reference:randomUUID(),amountUsdCents:10,metadata:JSON.stringify({campaignId:f.campaign.id}),createdAt:new Date(Date.now()-1000)},
        {userId:owner,type:'ads_spend',provider:'internal',status:'failed',reference:randomUUID(),amountUsdCents:99,metadata:JSON.stringify({campaignId:f.campaign.id})},
        {userId:foreign,type:'ads_spend',provider:'internal',status:'completed',reference:randomUUID(),amountUsdCents:99,metadata:JSON.stringify({campaignId:other.id})},
      ]);
      const billed=(await get('analytics/dashboard/timeseries')).body.data;
      expect(billed.reduce((sum:number,r:any)=>sum+r.spendUsd,0)).toBe(0.1);
      expect((await pool.query('select count(*)::int n from ads_settlement_claims')).rows[0].n).toBe(0);
    } finally {await app.close();}
  },30000);

  test('PLAN0104 signed redirects record valid, duplicate and changed-IP outcomes and reconcile audit HTTP', async () => {
    const prior={...process.env};
    Object.assign(process.env,{ADS_IMPRESSION_SIGNING_KEY:'plan0103-local-signing-secret-32-bytes',ADS_EVIDENCE_HASH_SECRET:'plan0103-local-evidence-secret-32-bytes'});
    try {
      const f=await settlementFixture(100_000_000n,'cpc',false);
      const tokens=new ImpressionTokenService(); const fraud=new FraudRulesService();
      const validate=jest.spyOn(fraud,'validateClick');
      const servedAt=new Date(Date.now()-1000);
      const [serve]=await db.insert(schema.adsServes).values({campaignId:f.campaign.id,creativeId:f.creative.id,promoterId:f.promoter.id,
        placementId:null,slotId:randomUUID(),slotHandle:'network',ipHash:'unknown',servedAt,contentSnapshot:{destinationUrl:'https://example.test'}}).returning();
      // Signed network tokens use the sentinel only in transport; storage retains null placement.
      const token=tokens.generateToken({servedId:serve.id,placementId:HOUSE_PLACEMENT_UUID,campaignId:f.campaign.id,creativeId:f.creative.id,promoterId:f.promoter.id,ipHash:'unknown'});
      const delivery=new DeliveryService(db,tokens,new AuctionEngineService(),fraud,undefined,new EvidenceService(db, {} as any));
      await expect(delivery.handleClick('imp_invalid.a',undefined,'Mozilla/5.0 Chrome/130')).rejects.toThrow('invalid or expired');
      expect(validate).not.toHaveBeenCalled();
      await new Promise(resolve => setTimeout(resolve, 350));
      const failedWrite = jest.spyOn(delivery, 'logInteraction').mockRejectedValueOnce(new Error('injected write failure'));
      expect(await delivery.handleClick(token,undefined,'Mozilla/5.0 Chrome/130')).toBe('https://example.test');
      failedWrite.mockRestore();
      const [pendingRecovery] = await db.select().from(schema.adsClicks);
      expect(pendingRecovery).toMatchObject({ interactionId: null, recordingReason: 'RECORDING_UNCONFIRMED' });
      const recoveryWorker = new DeliveryService(db, tokens, new AuctionEngineService(), new FraudRulesService(),
        undefined, new EvidenceService(db, {} as any));
      const results = await Promise.all([
        recoveryWorker.recoverRedirectAttempt(pendingRecovery.id),
        recoveryWorker.recoverRedirectAttempt(pendingRecovery.id),
      ]);
      expect(results).toContain(true);
      expect(await recoveryWorker.recoverRedirectAttempt(pendingRecovery.id)).toBe(false);
      expect((await db.select().from(schema.adsClicks))[0]).toMatchObject({
        interactionId: expect.any(String), recovery: null, recordingReason: null,
      });
      expect(validate).toHaveBeenCalledTimes(1);
      const restarted = new DeliveryService(db,tokens,new AuctionEngineService(),new FraudRulesService(),undefined,new EvidenceService(db, {} as any));
      await restarted.handleClick(token,undefined,'Mozilla/5.0 Chrome/131');
      expect(validate).toHaveBeenCalledTimes(1);
      await expect(delivery.handleClick(token,'192.0.2.11','Mozilla/5.0 Chrome/130')).resolves.toBe('https://example.test');
      expect(validate).toHaveBeenCalledTimes(1);
      const pending=(await pool.query("select interaction_id, recording_reason from ads_clicks where recording_reason is not null")).rows;
      expect(pending).toEqual([{interaction_id:null,recording_reason:'IP_BINDING_MISMATCH'}]);
      // Reproduce the durable state when ingestion commits and the link write is lost.
      const linkage = await pool.query("update ads_clicks r set interaction_id=null, recording_reason='RECORDING_UNCONFIRMED' from ads_interactions i where r.interaction_id=i.id and i.event_id=r.id and i.is_valid returning r.id");
      expect(linkage.rowCount).toBe(1);
      // A historical unlinked receipt has no persisted reason.
      await db.insert(schema.adsClicks).values({clickId:'clk_fixture_historical',serveId:serve.id,
        campaignId:f.campaign.id,promoterId:f.promoter.id,expiresAt:new Date(Date.now()+3600000)});
      const [staff]=await pool.query("insert into users(id,email,status) values($1,'click-audit@example.test','ACTIVE') returning id",[randomUUID()]).then(r=>r.rows);
      const campaigns=new CampaignsService(db,{} as any,{} as any);
      @Module({controllers:[ClickAuditController],providers:[{provide:DATABASE_TOKEN,useValue:db}]})
      class ClickAuditFixture {}
      const app=await NestFactory.create(ClickAuditFixture,{logger:false});
      const jwt=new JwtService({secret:'plan0104-isolated-report-key'});
      app.useGlobalGuards(new AdsAccessGuard(jwt,new Reflector(),db,{rolesFor:(actor:string)=>actor===staff.id?['ads_admin']:[]} as any));
      await app.listen(0,'127.0.0.1');
      const get=async(query:string,actor?:string)=>{
        const access=actor&&jwt.sign({sub:actor,email:'fixture@example.test',type:'access'},{expiresIn:'1m'});
        const response=await fetch((await app.getUrl())+'/admin/ads/click-audit?'+query,{
          headers:access?{Authorization:'Bearer '+access}:{},signal:AbortSignal.timeout(5000),
        });
        return {status:response.status,body:await response.json() as any};
      };
      try {
        const filter='campaign='+f.campaign.id;
        expect((await get(filter)).status).toBe(401);
        expect((await get(filter,owner)).status).toBe(403);
        expect((await get('campaign=invalid',staff.id)).status).toBe(400);
        const audit=await get(filter,staff.id);
        expect(audit.status).toBe(200);
        const pseudonym = audit.body.data.items[0].campaign;
        expect(pseudonym).toMatch(/^ad-[0-9a-f]{32}$/);
        expect(audit.body.data.items.every((item: any) => item.campaign === pseudonym)).toBe(true);
        await pool.query("update ads_campaigns set title = 'Renamed private title' where id = $1", [f.campaign.id]);
        expect((await get(filter, staff.id)).body.data.items[0].campaign).toBe(pseudonym);
        expect(audit.body.data.counts).toEqual({all:4,redirects:4,valid:1,rejected:1,missing:2,billed:0});
        expect((await get(filter+'&outcome=missing',staff.id)).body.data.items).toEqual(expect.arrayContaining([
          expect.objectContaining({event_id:null,valid:null,reason:'IP_BINDING_MISMATCH'}),
          expect.objectContaining({event_id:null,valid:null,reason:null}),
        ]));
        expect((await get('campaign='+randomUUID(),staff.id)).body.data.total).toBe(0);
        const slots=async(query:string,actor?:string)=>{
          const access=actor&&jwt.sign({sub:actor,email:'fixture@example.test',type:'access'},{expiresIn:'1m'});
          const response=await fetch((await app.getUrl())+'/admin/ads/click-audit/slots?'+query,{headers:access?{Authorization:'Bearer '+access}:{},signal:AbortSignal.timeout(5000)});
          return {status:response.status,body:await response.json() as any};
        };
        const [site]=await db.insert(schema.adsPromoterWebsites).values({promoterId:f.promoter.id,url:'https://slots.example.test',domain:'slots.example.test',verificationToken:randomUUID(),verificationMethod:'dns_txt'}).returning();
        const [made]=await db.insert(schema.adstationSlots).values({websiteId:site.id,promoterId:f.promoter.id,name:'Article 50% header',slotTagId:'cf-slot-click-audit-search'}).returning();
        const known={id:made.id,name:made.name,domain:site.domain,website:site.id};
        const slotRow={id:known.id,name:known.name,domain:known.domain};
        expect((await slots('')).status).toBe(401); expect((await slots('',owner)).status).toBe(403); expect((await slots('website=bad',staff.id)).status).toBe(400);
        expect((await slots('search='+known.id,staff.id)).body.data).toEqual([slotRow]);
        expect((await slots('website='+known.website+'&search='+encodeURIComponent(known.name.toUpperCase()),staff.id)).body.data).toContainEqual(slotRow);
        expect((await slots('website='+randomUUID(),staff.id)).body.data).toEqual([]); expect((await slots('search='+encodeURIComponent('Article%header'),staff.id)).body.data).toEqual([]);
        const campaignPage=await campaigns.campaignPage(owner,'all',1,10,'','clicks_desc');
        expect(campaignPage.items[0]).toMatchObject({clicksCount:4,validClicksCount:1,billedClicksCount:0});
      } finally { await app.close(); }
      const rows=(await pool.query("select is_valid,invalid_reason,verification_version from ads_interactions where type='click' order by created_at")).rows;
      expect(rows).toEqual([{is_valid:true,invalid_reason:null,verification_version:2},{is_valid:false,invalid_reason:'DUP_CLICK',verification_version:0}]);
      const journal = await pool.query(`
        select count(*)::int as records, count(distinct evidence.event_id)::int as events
        from ads_evidence_records evidence
        join ads_interactions interaction on interaction.id = evidence.event_id
        where interaction.serve_id = $1 and interaction.type = 'click'
      `, [serve.id]);
      expect(journal.rows).toEqual([{ records: 2, events: 2 }]);
      expect((await pool.query('select count(*)::int n from ads_settlement_claims')).rows[0].n).toBe(0);
    } finally {process.env=prior;}
  },30000);

  test.each(['cpm', 'cpc'] as const)('PLAN0102 daily reports reconcile %s expense, receipts and ownership over HTTP', async model => {
    const cpm = model === 'cpm';
    const price = cpm ? 6_000_000n : 100_000_000n;
    const f = await settlementFixture(price, model);
    @Module({controllers:[ReportsController],providers:[{provide:ReportsService,useValue:new ReportsService(db)}]})
    class ReportsFixture {}
    const jwt = new JwtService({secret:'plan0102-report-isolation-key'});
    const app = await NestFactory.create(ReportsFixture,{logger:false});
    app.setGlobalPrefix('api/v1');
    app.useGlobalGuards(new AdsAccessGuard(jwt,new Reflector(),db,{rolesFor:()=>[]} as any));
    await app.listen(0,'127.0.0.1');
    const get = async (query:string, actor?:string) => {
      const token=actor && jwt.sign({sub:actor,email:'fixture@example.test',type:'access'},{expiresIn:'2m'});
      const response=await fetch((await app.getUrl())+'/api/v1/reports/daily?'+query,{
        headers:token?{Authorization:'Bearer '+token}:{},signal:AbortSignal.timeout(5000),
      });
      return {status:response.status,body:await response.json() as any};
    };
    const today = new Intl.DateTimeFormat('en-CA',{timeZone:'Africa/Lagos',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
    const range = 'from='+today+'&to='+today+'&compare=true';
    try {
      expect((await get(range)).status).toBe(401);
      expect((await get('from=2026-02-30',owner)).status).toBe(400);
      expect((await get('role=admin',owner)).status).toBe(400);
      expect((await get('compare=yes',owner)).status).toBe(400);
      const [website] = await db.insert(schema.adsPromoterWebsites).values({
        promoterId: f.promoter.id, domain: 'settled-counts.example.test',
        url: 'https://settled-counts.example.test', verificationToken: randomUUID(),
        verificationMethod: 'dns_txt',
      }).returning();
      const { serve } = await f.add();
      await db.update(schema.adsServes).set({ websiteId: website.id }).where(eq(schema.adsServes.id, serve.id));
      const promoters = new PromotersService(db);
      expect(await promoters.getWebsites(f.promoter.id)).toEqual([expect.objectContaining({
        id: website.id, impressionCount: '0', clickCount: '0',
      })]);
      if (!cpm) {
        await db.insert(schema.adsInteractions).values([true, true, false].map(isValid => ({
          serveId: serve.id, promoterId: f.promoter.id, type: 'viewable_impression' as const, isValid,
          eventId: randomUUID(),
        })));
        expect(await promoters.getWebsites(f.promoter.id)).toEqual([expect.objectContaining({
          id: website.id, impressionCount: '1', clickCount: '0',
        })]);
      }
      await f.svc.settle(f.campaign.id,randomUUID(),new Date());
      expect(await promoters.getWebsites(f.promoter.id)).toEqual([expect.objectContaining({
        id: website.id, impressionCount: '1', clickCount: cpm ? '0' : '1',
      })]);
      const fractional=(await get(range,owner)).body.data;
      expect(fractional.totals).toMatchObject({spend:price.toString(),posted:cpm?'0':'100000000',
        billableImpressions:cpm?'1':'0',billableClicks:cpm?'0':'1'});
      await f.add();
      await f.svc.settle(f.campaign.id,randomUUID(),new Date());
      if (!cpm) {
        const [item] = await db.select().from(schema.adsPromoterSettlementItems).limit(1);
        // Fixture states reflect a cleared receipt, an audited advertiser rebate,
        // and a recovery posted against the promoter's cleared earnings.
        await pool.query("update billing_transactions set status='completed' where id=$1",[item.billingTransactionId]);
        await db.insert(schema.billingTransactions).values([
          {userId:owner,type:'internal_credit',provider:'internal',status:'completed',reference:randomUUID(),
            idempotencyKey:'ads-rejection:v1:'+randomUUID(),amountUsdCents:3,createdAt:new Date(Date.now()-1000),metadata:JSON.stringify({campaignId:f.campaign.id})},
          {userId:f.publisher,type:'internal_debit',provider:'internal',status:'completed',reference:randomUUID(),
            idempotencyKey:'ads-recovery:v1:'+randomUUID(),amountUsdCents:1,createdAt:new Date(Date.now()-1000),metadata:JSON.stringify({itemId:item.id})},
        ]);
      }
      const advertiser=await get(range,owner);
      expect(advertiser.status).toBe(200);
      const spend = (price * 2n).toString();
      expect(advertiser.body.data.totals).toMatchObject({spend,posted:cpm?'10000000':'200000000',credits:cpm?'0':'30000000',
        billableImpressions:cpm?'2':'0',billableClicks:cpm?'0':'2'});
      expect(advertiser.body.data.daily[0]).toMatchObject({date:today,incomplete:true,spend});
      expect(advertiser.body.data.comparison.totals.spend).toBe('0');
      expect(advertiser.body.data.breakdown.some((row:any)=>row.creativeId===f.creative.id && row.spend===spend)).toBe(true);
      // PLAN-0230: spend by ad type adds up, and money tied to no ad is left out.
      expect(advertiser.body.data.byType).toEqual([expect.objectContaining({adType:f.creative.adType,spend,posted:'0'})]);
      expect((await get(range,f.publisher)).body.data.totals.spend).toBe('0');
      const earnings=(await get(range+'&role=promoter',f.publisher)).body.data;
      expect(advertiser.body.data.breakdown).toEqual(expect.arrayContaining([
        expect.objectContaining({ campaignId: f.campaign.id, campaign: f.campaign.title }),
      ]));
      expect(earnings.breakdown).not.toHaveLength(0);
      expect(earnings.byType).toEqual([expect.objectContaining({adType:f.creative.adType,confirmed:expect.any(String)})]);
      expect(earnings.byType[0]).not.toHaveProperty('spend');
      for (const row of earnings.breakdown) {
        expect(row.campaignId).toMatch(/^[0-9a-f]{64}$/);
        expect(row.campaignId).not.toBe(f.campaign.id);
        if (row.creativeId) {
          expect(row.creativeId).toMatch(/^[0-9a-f]{64}$/);
          expect(row.creativeId).not.toBe(f.creative.id);
        }
        expect(row).not.toHaveProperty('campaign');
        expect(row).not.toHaveProperty('creative');
      }
      expect(earnings.totals).not.toHaveProperty('spend');
      const metricsOnly = (report: any) => [
        report.totals, report.comparison.totals,
        ...report.daily.map(({ date, incomplete, ...metrics }: any) => metrics),
        ...report.breakdown.map(({ campaignId, creativeId, campaign, creative, ...metrics }: any) => metrics),
      ];
      for (const values of metricsOnly(earnings)) {
        expect(Object.keys(values).sort()).toEqual(['adjustments','billableClicks','billableImpressions','confirmed','pending',
          'promoConfirmed','promoImpressions','promoPending']);
      }
      for (const values of metricsOnly(advertiser.body.data)) {
        expect(Object.keys(values).sort()).toEqual(['billableClicks','billableImpressions','billedClicks','bonusImpressions','bonusSpend','clicks',
          'cpcSpend','cpmSpend','credits','impressions','posted','spend','validClicks']);
      }
      expect(earnings.totals).toMatchObject({billableImpressions:cpm?'2':'0',billableClicks:cpm?'0':'2',
        adjustments:cpm?'0':'-10000000'});
      if (!cpm) {
        expect(BigInt(earnings.totals.confirmed)).toBeGreaterThan(0n);
        expect(BigInt(earnings.totals.pending) + BigInt(earnings.totals.confirmed)).toBe(110000000n);
      }
      const unrelated = (await get(range+'&role=promoter',owner)).body.data.totals;
      expect(unrelated).toMatchObject({billableImpressions:'0',billableClicks:'0',pending:'0',confirmed:'0'});
      const ts = require('typescript');
      const consumer: any = {};
      const source = readFileSync(resolve(__dirname,'../../../../frontend/web/ads/src/lib/daily-reports.ts'),'utf8');
      require('vm').runInNewContext(ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText,{
        exports:consumer, URLSearchParams, require:()=>({apiData:async()=>advertiser.body.data}),
      });
      expect((await consumer.readDailyReport('advertiser',range,new AbortController().signal)).totals.spend).toBe(spend);
    } finally {await app.close();}
  },30000);

  test('PLAN0144 report pseudonyms backfill old campaigns and remain stable across reruns', async () => {
    const f = await settlementFixture();
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query('alter table ads_campaigns disable trigger assign_campaign_report_pseudonym');
      const legacy = await client.query('update ads_campaigns set report_pseudonym = null where id = $1 returning report_pseudonym', [f.campaign.id]);
      expect(legacy.rows[0].report_pseudonym).toBeNull();
      await client.query('alter table ads_campaigns enable trigger assign_campaign_report_pseudonym');
      await client.query('commit');
    } catch (error) {
      await client.query('rollback');
      throw error;
    } finally {
      client.release();
    }
    const backfill = async () => (await pool.query('select backfill_campaign_report_pseudonyms() as count')).rows[0].count;
    expect(await backfill()).toBe(1);
    const [updated] = await db.select().from(schema.adsCampaigns).where(eq(schema.adsCampaigns.id, f.campaign.id));
    expect(updated.reportPseudonym).toMatch(/^ad-[0-9a-f]{32}$/);
    expect(await backfill()).toBe(0);
    const [unchanged] = await db.select().from(schema.adsCampaigns).where(eq(schema.adsCampaigns.id, f.campaign.id));
    expect(unchanged.reportPseudonym).toBe(updated.reportPseudonym);
  });

  test('PLAN0110 supported account preferences persist without changing another account',async()=>{
    await pool.query('alter table users add column if not exists updated_at timestamp default now()');
    const other=randomUUID();
    await pool.query("insert into users(id,email,status) values($1,'locale-other@example.test','ACTIVE')",[other]);
    const auth=new AuthService(db,{} as any,{} as any,new JwtService());
    await expect(auth.updatePreferredLocale(owner,'unsupported')).rejects.toThrow('supported language');
    await expect(auth.updatePreferredLocale(randomUUID(),'fr')).rejects.toThrow('not available');
    for(const locale of ['pt-BR','ar','yo','pcm']){
      expect(await auth.updatePreferredLocale(owner,locale)).toEqual({preferredLocale:locale});
      expect((await pool.query('select preferred_locale from users where id=$1',[owner])).rows[0].preferred_locale).toBe(locale);
      expect((await pool.query('select preferred_locale from users where id=$1',[other])).rows[0].preferred_locale).toBe('en');
    }
  });

  test('PLAN0130 inactive House registration uses owned ready assets and creates no ad or financial events',async()=>{
    const manifest=JSON.parse(readFileSync(resolve(__dirname,'../../../../frontend/assets/house-ads/plan0130/manifest.json'),'utf8'));
    const admin=new AdminHouseAdsController(db),first=manifest.assets[0];
    await expect(admin.createHouseCreative({title:'Foreign asset',headline:'',bodyText:'',imageAssetId:randomUUID(),imageUrl:'https://ads.crimfig.com/api/v1/uploads/media/missing',isActive:false},{user:{sub:owner}})).rejects.toThrow('ready asset');
    expect((await pool.query('select count(*)::int n from ads_house_creatives')).rows[0].n).toBe(0);
    for(const sample of manifest.assets){
      const [asset]=await db.insert(schema.adsMediaAssets).values({ownerId:owner,storageKey:sample.sha256,cdnUrl:`/api/v1/uploads/media/${sample.sha256}`,mimeType:sample.mime,bytes:sample.bytes,width:sample.width,height:sample.height,sha256:sample.sha256,status:'ready'}).returning();
      const created=await admin.createHouseCreative({title:`PLAN0130 ${sample.family}/${sample.preset}`,headline:'',bodyText:'',imageAssetId:asset.id,imageUrl:`https://ads.crimfig.com${asset.cdnUrl}`,targetPreset:sample.preset,width:sample.width,height:sample.height,isActive:false},{user:{sub:owner}});
      expect(created.data).toMatchObject({isActive:false,targetPreset:sample.preset,width:sample.width,height:sample.height,imageAssetId:asset.id});
    }
    expect((await pool.query('select count(*)::int n from ads_house_creatives')).rows[0].n).toBe(27);
    for(const table of ['ads_serves','ads_interactions','billing_transactions','ads_settlement_claims'])expect((await pool.query(`select count(*)::int n from ${table}`)).rows[0].n).toBe(0);
  });

  test('PLAN0129 managed slot HTTP enforces guards, DTOs and immutable replay receipts',async()=>{
    const [promoter]=await db.insert(schema.adsPromoters).values({userId:owner,type:'WEBSITE'}).returning();
    const [site]=await db.insert(schema.adsPromoterWebsites).values({promoterId:promoter.id,url:'https://managed.example.test',domain:'managed.example.test',verificationToken:randomUUID(),verificationMethod:'dns_txt',verificationStatus:'verified',verificationExpiresAt:new Date(Date.now()+86400000),policyStatus:'approved'}).returning();
    @Module({controllers:[PublisherInventoryController],providers:[{provide:PublisherSlotsService,useValue:new PublisherSlotsService(db)},{provide:PromotersService,useValue:new PromotersService(db)},{provide:SetupChecksService,useValue:{}}]})class ManagedSlotFixture{}
    const jwt=new JwtService({secret:'plan0129-local-http-only-key'}),grants={rolesFor:()=>[]} as unknown as AdsStaffGrants;
    const app=await NestFactory.create(ManagedSlotFixture,{logger:false});app.setGlobalPrefix('api/v1');app.useGlobalPipes(new ValidationPipe({transform:true,whitelist:true}));app.useGlobalGuards(new AdsAccessGuard(jwt,new Reflector(),db,grants));await app.listen(0,'127.0.0.1');
    const request=async(path:string,method:string,body:any,actor=owner)=>{const response=await fetch((await app.getUrl())+'/api/v1/publisher/'+path,{method,headers:{'Content-Type':'application/json',...(actor?{Authorization:'Bearer '+jwt.sign({sub:actor,email:'fixture@example.test',type:'access'},{expiresIn:'2m'})}:{})},body:JSON.stringify(body),signal:AbortSignal.timeout(10000)});return {status:response.status,body:await response.json() as any};};
    const input={requestId:randomUUID(),websiteId:site.id,name:'HTTP slot',slotType:'network',format:'general',allowedAdTypes:['image'],allowedPresetIds:[]};
    try{
      expect((await request('slots/managed','POST',input,'')).status).toBe(401);
      expect((await request('slots/managed','POST',{...input,requestId:'invalid'})).status).toBe(400);
      const created=await request('slots/managed','POST',input);expect(created.status).toBe(201);
      const replay=await request('slots/managed','POST',input);expect(replay.body.data.id).toBe(created.body.data.id);
      const slot=created.body.data,path=`slots/${slot.id}/managed`,control={requestId:randomUUID(),expectedUpdatedAt:slot.updatedAt};
      expect((await request(path,'PATCH',{...control,expectedUpdatedAt:'2000-01-01T00:00:00Z',name:'Stale'})).status).toBe(409);
      const updated=await request(path,'PATCH',{...control,name:'Updated HTTP slot'});expect(updated.status).toBe(200);
      const retired=await request(path,'DELETE',{requestId:randomUUID(),expectedUpdatedAt:updated.body.data.updatedAt});expect(retired.status).toBe(200);expect(retired.body.data.retiredAt).toBeTruthy();
    }finally{await app.close();}
  });

  test('PLAN0129 managed slots preserve ownership, retry identity, stale-edit isolation and retired history',async()=>{
    const f=await settlementFixture(100_000_000n,'cpc',false);
    const [site]=await db.insert(schema.adsPromoterWebsites).values({promoterId:f.promoter.id,url:'https://slots.example.test',domain:'slots.example.test',verificationToken:randomUUID(),verificationMethod:'dns_txt',verificationStatus:'verified',verificationExpiresAt:new Date(Date.now()+86400000),policyStatus:'approved'}).returning();
    const service=new PublisherSlotsService(db),create={requestId:randomUUID(),websiteId:site.id,name:'Article placement',slotType:'network',format:'general',allowedPresetIds:[],allowedAdTypes:['image'],responsive:true};
    await expect(service.managedMutation(randomUUID(),'create',undefined,create)).rejects.toThrow('unauthorized');
    await expect(service.managedMutation(f.promoter.id,'create',undefined,{...create,name:'   '})).rejects.toThrow('slot name');
    await expect(service.managedMutation(f.promoter.id,'create',undefined,{...create,allowedPresetIds:['unapproved']})).rejects.toThrow('approved image sizes');
    const [first,replayed]=await Promise.all([service.managedMutation(f.promoter.id,'create',undefined,create),service.managedMutation(f.promoter.id,'create',undefined,create)]);
    expect(first.id).toBe(replayed.id);expect(first.presetPolicy).toBe('auto_any_approved');expect(first.allowedPresetIds).toBeNull();
    expect((await pool.query('select count(*)::int n from adstation_slots where website_id=$1',[site.id])).rows[0].n).toBe(1);
    await expect(service.managedMutation(f.promoter.id,'create',undefined,{...create,name:'Changed request'})).rejects.toThrow('different changes');
    const edit={requestId:randomUUID(),expectedUpdatedAt:new Date(first.updatedAt).toISOString(),name:'Article updated'};
    await expect(service.managedMutation(randomUUID(),'update',first.id,edit)).rejects.toThrow('unauthorized');
    await expect(service.managedMutation(f.promoter.id,'update',first.id,{...edit,expectedUpdatedAt:'2000-01-01T00:00:00Z'})).rejects.toThrow('Reload');
    const results=await Promise.allSettled([service.managedMutation(f.promoter.id,'update',first.id,edit),service.managedMutation(f.promoter.id,'update',first.id,{...edit,requestId:randomUUID(),name:'Competing edit'})]);
    expect(results.filter(item=>item.status==='fulfilled')).toHaveLength(1);expect(results.filter(item=>item.status==='rejected')).toHaveLength(1);
    const [current]=await db.select().from(schema.adstationSlots).where(eq(schema.adstationSlots.id,first.id));
    const retire={requestId:randomUUID(),expectedUpdatedAt:new Date(current.updatedAt).toISOString()};
    const retired=await service.managedMutation(f.promoter.id,'retire',first.id,retire);
    expect(retired.retiredAt).toBeTruthy();expect(retired.lifecycleStatus).toBe('disabled');expect(retired.isActive).toBe(false);
    expect((await service.managedMutation(f.promoter.id,'retire',first.id,retire)).id).toBe(first.id);
    await expect(service.updateSlot(f.promoter.id,first.id,{lifecycleStatus:'active'})).rejects.toThrow('Retired');
    expect((await db.select().from(schema.adsSupplyStateHistory).where(eq(schema.adsSupplyStateHistory.entityId,first.id))).length).toBeGreaterThan(2);
    expect((await pool.query('select count(*)::int n from adstation_slots where id=$1',[first.id])).rows[0].n).toBe(1);
    const next=await service.managedMutation(f.promoter.id,'create',undefined,{...create,requestId:randomUUID()});expect(next.slotTagId).not.toBe(first.slotTagId);
  });

  test('PLAN0124 fresh House clicks stay non-payable; expired clicks only navigate',async()=>{
    const prior={...process.env};
    Object.assign(process.env,{ADS_IMPRESSION_SIGNING_KEY:'plan0124-disposable-signing-key-32-bytes',ADS_EVIDENCE_HASH_SECRET:'plan0124-disposable-evidence-key-32-bytes'});
    try {
      const f=await settlementFixture(100_000_000n,'cpc',false);
      const tokens=new ImpressionTokenService();
      const houseId='00000000-0000-4000-8000-00000000cf01',creativeId=randomUUID();
      const [serve]=await db.insert(schema.adsServes).values({campaignId:null,creativeId:null,promoterId:f.promoter.id,
        placementId:null,slotId:randomUUID(),slotHandle:'house-fixture',inventoryClass:'house',financialEligibility:'invalid',
        houseCreativeId:creativeId,houseDestinationUrl:'https://example.test/house',ipHash:tokens.hashIp('192.0.2.1')}).returning();
      const token=tokens.generateToken({servedId:serve.id,placementId:HOUSE_PLACEMENT_UUID,campaignId:houseId,
        creativeId,promoterId:f.promoter.id,ipHash:tokens.hashIp('192.0.2.1')});
      const delivery=new DeliveryService(db,tokens,new AuctionEngineService(),new FraudRulesService(),undefined,new EvidenceService(db,{} as any));
      expect(await delivery.handleClick(token,'192.0.2.2','Mozilla/5.0 Chrome/130')).toBe('https://example.test/house');
      const events=await db.select().from(schema.adsInteractions).where(eq(schema.adsInteractions.serveId,serve.id));
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({verificationVersion:0,isValid:false,financialEligibility:'invalid'});
      const clock=jest.spyOn(Date,'now').mockReturnValue(Date.now()+59*60*1000);
      try {expect(await delivery.handleClick(token,'192.0.2.3')).toBe('https://example.test/house');}
      finally {clock.mockRestore();}
      expect((await db.select().from(schema.adsInteractions).where(eq(schema.adsInteractions.serveId,serve.id)))).toHaveLength(1);
      expect((await pool.query('select count(*)::int n from ads_settlement_claims')).rows[0].n).toBe(0);
    } finally {process.env=prior;}
  });

  test('PLAN0123 live settings preserve approved delivery and settlement identity',async()=>{
    const f=await settlementFixture();
    const [before]=await db.select().from(schema.adsCampaigns).where(require('drizzle-orm').eq(schema.adsCampaigns.id,f.campaign.id));
    const settings=new CampaignsService(db,{} as any,{} as any);
    await settings.saveCampaign(before.id,owner,{
      requestId:randomUUID(),expectedRevision:before.contentRevision,expectedUpdatedAt:before.updatedAt.toISOString(),
      title:'Live settings with funded escrow',
    },true);
    const after=(await pool.query('select * from ads_campaigns where id=$1',[before.id])).rows[0];
    expect(after.current_submission_id).toBe(before.currentSubmissionId);
    expect(after.approved_submission_id).toBe(before.approvedSubmissionId);
    expect(after.content_revision).toBe(before.contentRevision);
    const {event}=await f.add();
    await f.svc.settle(before.id,randomUUID(),new Date());
    const claims=(await pool.query('select * from ads_settlement_claims where interaction_id=$1',[event.id])).rows;
    expect(claims).toHaveLength(1);
    expect((await pool.query('select consumed_usd_cents from ads_campaign_escrows where campaign_id=$1',[before.id])).rows[0].consumed_usd_cents).toBe('10');
  });
  test('PLAN0101 advertiser campaign metrics are owner-scoped and returned over HTTP', async () => {
    const own = await settlementFixture(100_000_000n, 'cpc', false);
    await db.insert(schema.adsInteractions).values([
      { placementId: own.placement.id, promoterId: own.promoter.id, type: 'impression', isValid: true },
      { placementId: own.placement.id, promoterId: own.promoter.id, type: 'impression', isValid: true },
      { placementId: own.placement.id, promoterId: own.promoter.id, type: 'viewable_impression', isValid: true },
      { placementId: own.placement.id, promoterId: own.promoter.id, type: 'click', isValid: true },
      { placementId: own.placement.id, promoterId: own.promoter.id, type: 'click', isValid: false },
      { placementId: own.placement.id, promoterId: own.promoter.id, type: 'hover', isValid: true },
      { placementId: own.placement.id, promoterId: own.promoter.id, type: 'touch', isValid: true },
      { placementId: own.placement.id, promoterId: own.promoter.id, type: 'render', isValid: true },
    ]);

    const foreignAdvertiser = randomUUID();
    const foreignPublisher = randomUUID();
    await pool.query("insert into users(id,email,status) values($1,'foreign-advertiser@example.test','ACTIVE'),($2,'foreign-publisher@example.test','ACTIVE')", [foreignAdvertiser, foreignPublisher]);
    const [foreignCampaign] = await db.insert(schema.adsCampaigns).values({
      advertiserId: foreignAdvertiser,
      title: 'Foreign campaign',
      budgetUsdCents: 1000,
      remainingBudgetUsdCents: 1000,
      status: 'paused',
      moderationStatus: 'approved',
      pricingVersion: 2,
      pricingModel: 'cpc',
      contentRevision: 1,
      approvedRevision: 1,
    }).returning();
    const [foreignPromoter] = await db.insert(schema.adsPromoters).values({ userId: foreignPublisher, type: 'INDIVIDUAL' }).returning();
    const [foreignStack] = await db.insert(schema.adsCreativeStacks).values({ campaignId: foreignCampaign.id, name: 'Foreign stack', position: 1 }).returning();
    const [foreignCreative] = await db.insert(schema.adsCreatives).values({
      campaignId: foreignCampaign.id,
      adStackId: foreignStack.id,
      headline: 'Foreign creative',
      destinationUrl: 'https://example.test/foreign',
      status: 'active',
      reviewStatus: 'approved',
    }).returning();
    const [foreignPlacement] = await db.insert(schema.adsPlacements).values({
      campaignId: foreignCampaign.id,
      creativeId: foreignCreative.id,
      promoterId: foreignPromoter.id,
      placementToken: randomUUID(),
    }).returning();
    await db.insert(schema.adsInteractions).values({
      placementId: foreignPlacement.id,
      promoterId: foreignPromoter.id,
      type: 'impression',
      isValid: true,
    });

    @Module({
      controllers: [CampaignsController],
      providers: [{ provide: CampaignsService, useValue: new CampaignsService(db, {} as any, {} as any) }],
    })
    class CampaignMetricsFixture {}
    const jwt = new JwtService({ secret: 'plan0101-isolated-test-signing-key' });
    const app = await NestFactory.create(CampaignMetricsFixture, { logger: false });
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
    app.useGlobalGuards(new AdsAccessGuard(jwt, new Reflector(), db, { rolesFor: () => [] } as any));
    await app.listen(0, '127.0.0.1');

    async function campaignPage(actor: string, query = '') {
      const token = jwt.sign({ sub: actor, email: 'fixture@example.test', type: 'access' }, { expiresIn: '2m' });
      const response = await fetch((await app.getUrl()) + '/api/v1/campaigns/page' + query, {
        headers: { Authorization: 'Bearer ' + token },
        signal: AbortSignal.timeout(5000),
      });
      return { status: response.status, body: await response.json() as any };
    }

    try {
      expect((await campaignPage(owner, '?page=0')).status).toBe(400);

      const ownPage = await campaignPage(owner);
      expect(ownPage.status).toBe(200);
      expect(ownPage.body.data.items).toHaveLength(1);
      expect(ownPage.body.data.items[0]).toMatchObject({
        id: own.campaign.id,
        impressionsCount: 2,
        clicksCount: 2,
        validClicksCount: 1,
        billedClicksCount: 0,
        hoversCount: 1,
        touchesCount: 1,
      });

      const foreignPage = await campaignPage(foreignAdvertiser);
      expect(foreignPage.status).toBe(200);
      expect(foreignPage.body.data.items).toHaveLength(1);
      expect(foreignPage.body.data.items[0]).toMatchObject({
        id: foreignCampaign.id,
        impressionsCount: 1,
        clicksCount: 0,
        hoversCount: 0,
        touchesCount: 0,
      });
    } finally {
      await app.close();
    }
  }, 30000);
  test('PLAN0081 readiness HTTP scopes accounts and distinguishes House, paid serve and render', async () => {
    const f = await settlementFixture(undefined, undefined, false);
    await pool.query("update ads_campaigns set status='active' where id=$1", [f.campaign.id]);
    const staff = randomUUID();
    await pool.query('update users set is_email_verified=false where id=$1', [owner]);
    await pool.query("insert into users(id,email,status) values($1,'readiness-staff@example.test','ACTIVE')", [staff]);
    const { serve, event } = await f.add();
    await pool.query("update ads_serves set inventory_class='house' where id=$1", [serve.id]);
    @Module({ controllers: [CampaignsController, AdminPerformanceController], providers: [{ provide: DATABASE_TOKEN, useValue: db }, {
      provide: CampaignsService, useValue: new CampaignsService(db, {} as any, {} as any),
    }] })
    class ReadinessFixture {}
    const jwt = new JwtService({ secret: 'local-readiness-test-key' });
    const grants = { rolesFor: (id: string) => id === staff ? ['ads_admin'] : [] } as unknown as AdsStaffGrants;
    const app = await NestFactory.create(ReadinessFixture, { logger: false });
    app.setGlobalPrefix('api/v1');
    app.useGlobalGuards(new AdsAccessGuard(jwt, new Reflector(), db, grants));
    await app.listen(0, '127.0.0.1');
    async function request(actor: string, admin = false, path?: string) {
      const prefix = admin ? 'admin/' : '';
      const token = jwt.sign({ sub: actor, email: 'fixture@example.test', type: 'access' }, { expiresIn: '2m' });
      const response = await fetch((await app.getUrl()) + (path ?? '/api/v1/campaigns/' + prefix + f.campaign.id + '/delivery-readiness'), {
        headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(5000),
      });
      return { status: response.status, body: await response.json() as any };
    }
    try {
      expect((await request(f.publisher)).status).toBe(404);
      expect((await request(owner, true)).status).toBe(403);
      const own = await request(owner);
      const admin = await request(staff, true);
      expect(own.status).toBe(200);
      expect(admin.status).toBe(200);
      const gate = (result: typeof own, code: string) => result.body.data.gates.find((g: any) => g.gateCode === code);
      expect(gate(own, 'ADVERTISER_EMAIL').status).toBe('action_required');
      expect(gate(own, 'ADVERTISER_EMAIL').action).toBe('verify_email');
      expect(gate(admin, 'ADVERTISER_EMAIL').action).toBeUndefined();
      expect(gate(own, 'PAID_SERVE').status).toBe('unknown');
      expect(gate(admin, 'PAID_SERVE').status).toBe('unknown');
      await pool.query("update ads_serves set inventory_class='paid' where id=$1", [serve.id]);
      const issued = await request(owner);
      expect(gate(issued, 'PAID_SERVE').status).toBe('observed');
      expect(gate(issued, 'PAID_RENDER').status).toBe('unknown');
      expect(gate(issued, 'BILLABLE_EVENT').status).toBe('unknown');
      expect(gate(issued, 'RECONCILIATION').status).toBe('unknown');
      await db.insert(schema.adsInteractions).values({ placementId: f.placement.id, promoterId: f.promoter.id,
        serveId: serve.id, type: 'render', isValid: true });
      const rendered = await request(owner);
      expect(gate(rendered, 'PAID_RENDER').status).toBe('observed');
      expect(gate(rendered, 'BILLABLE_EVENT').status).toBe('unknown');
      expect(rendered.body.data).not.toHaveProperty('publisherId');
      const [reservation] = await db.insert(schema.adsOpportunityReservations).values({
        campaignId: f.campaign.id, serveId: serve.id, opportunityId: randomUUID(),
        state: 'CLAIMED', claimedAt: new Date(), claimEventId: event.id, expiresAt: new Date(Date.now() + 60000),
      }).returning();
      await pool.query('update ads_serves set opportunity_reservation_id=$1 where id=$2', [reservation.id, serve.id]);
      expect(gate(await request(owner), 'BILLABLE_EVENT').status).toBe('pending');
      await db.insert(schema.adsEventAssessments).values({ eventId: event.id, campaignId: f.campaign.id,
        requestId: randomUUID(), actorId: staff, policyVersion: 'local-fixture', outcome: 'eligible',
        reasonCodes: [], features: {}, recordHash: 'fixture', keyId: 'fixture' });
      const assessed = await request(owner);
      expect(gate(assessed, 'BILLABLE_EVENT').status).toBe('observed');
      expect(gate(assessed, 'RECONCILIATION').status).toBe('unknown');

      const operations = '/api/v1/admin/ads/readiness/operations';
      expect((await request(owner, false, operations)).status).toBe(403);
      const sample = await request(staff, false, operations);
      expect(sample.status).toBe(200);
      expect(sample.body.data).toMatchObject({ campaigns: 1, unverifiedAdvertisers: 1, managerReviewCampaigns: 0 });
    } finally { await app.close(); }
  });

  test('independent rejection invalidates the fractional claim chain and rebates only its funded cents once', async () => {
    const f = await settlementFixture(6_000_000n, 'cpm');
    for (let n = 0; n < 3; n++) { await f.add(); await f.svc.settle(f.campaign.id, randomUUID(), new Date()); }
    const escrow = (await pool.query('select * from ads_campaign_escrows')).rows[0];
    const preparer = randomUUID(), reviewer = randomUUID();
    for (const actor of [preparer, reviewer]) await pool.query("insert into users(id,email,status) values($1,'operator@example.test','ACTIVE')", [actor]);
    const authority = await clearanceFor([preparer, reviewer, owner]);
    const svc = new AdRejectionService(db, authority);
    await expect(svc.prepare(owner, escrow.id, f.promoter.id, 'report')).rejects.toThrow('beneficiaries');
    const draft = await svc.prepare(preparer, escrow.id, f.promoter.id, 'fraud-claim-chain');
    expect(draft.rebateUsdCents).toBe(1); expect(draft.claims).toBe(3);
    await expect(svc.prepare(reviewer, escrow.id, f.promoter.id, 'replacement')).rejects.toThrow('immutable');
    await expect(svc.approve(preparer, escrow.id, f.promoter.id, draft.draftId)).rejects.toThrow('Independent');
    await f.add();
    await f.svc.settle(f.campaign.id, randomUUID(), new Date());
    expect((await pool.query('select count(*)::int count from ads_settlement_claims')).rows[0].count).toBe(3);
    const item = (await pool.query('select * from ads_promoter_settlement_items')).rows[0];
    await pool.query("update ads_promoter_settlement_items set hold_expires_at=now()-interval '1 second'");
    const clearance = await authority.prepare(preparer, item.id, 'cannot-release-quarantined-chain');
    await expect(authority.approve(reviewer, item.id, clearance.draftId)).rejects.toThrow('rejection review');
    await Promise.all(Array.from({ length: 4 }, () => svc.approve(reviewer, escrow.id, f.promoter.id, draft.draftId)));
    expect((await pool.query('select balance_usd_cents from billing_wallets where user_id=$1', [owner])).rows[0].balance_usd_cents).toBe(1001);
    expect((await pool.query('select count(*)::int count from ads_settlement_rebates')).rows[0].count).toBe(1);
    expect((await pool.query('select is_valid from ads_interactions where id in (select interaction_id from ads_settlement_claims)')).rows.every((row: any) => row.is_valid === false)).toBe(true);
    expect((await pool.query('select carry_nanos from ads_settlement_carries')).rows[0].carry_nanos).toBe('8000000');
    expect((await pool.query('select consumed_usd_cents from ads_campaign_escrows')).rows[0].consumed_usd_cents).toBe('1');
    expect((await pool.query('select clearance_status from ads_promoter_settlement_items')).rows[0].clearance_status).toBe('penalized');
  });
  test('rejection receipt failure rolls rebate, claim invalidation and item changes back together', async () => {
    const f = await settlementFixture(); await f.add(); await f.svc.settle(f.campaign.id, randomUUID(), new Date());
    const escrow = (await pool.query('select * from ads_campaign_escrows')).rows[0];
    const actors = [randomUUID(), randomUUID()];
    for (const actor of actors) await pool.query("insert into users(id,email,status) values($1,'operator@example.test','ACTIVE')", [actor]);
    const svc = new AdRejectionService(db, await clearanceFor(actors));
    const draft = await svc.prepare(actors[0], escrow.id, f.promoter.id, 'fraud-proof');
    await pool.query("create function reject_rebate() returns trigger language plpgsql as $$ begin raise exception 'injected rebate failure'; end $$");
    await pool.query('create trigger reject_rebate before insert on ads_settlement_rebates for each row execute function reject_rebate()');
    try {
      await expect(svc.approve(actors[1], escrow.id, f.promoter.id, draft.draftId)).rejects.toThrow();
      expect((await pool.query('select balance_usd_cents from billing_wallets where user_id=$1', [owner])).rows[0].balance_usd_cents).toBe(1000);
      expect((await pool.query('select is_valid from ads_interactions')).rows[0].is_valid).toBe(true);
      expect((await pool.query('select clearance_status from ads_promoter_settlement_items')).rows[0].clearance_status).toBe('pending');
      expect((await pool.query('select processed from billing_provider_events where id=$1', [draft.draftId])).rows[0].processed).toBe(false);
    } finally {
      await pool.query('drop trigger reject_rebate on ads_settlement_rebates'); await pool.query('drop function reject_rebate()');
    }
    await svc.approve(actors[1], escrow.id, f.promoter.id, draft.draftId);
    expect((await pool.query('select balance_usd_cents from billing_wallets where user_id=$1', [owner])).rows[0].balance_usd_cents).toBe(1010);
  });
  test('released earnings become debt and recover only from future clearance, with rollback and duplicate protection', async () => {
    const f = await settlementFixture(); await f.add(); await f.svc.settle(f.campaign.id, randomUUID(), new Date());
    const escrow = (await pool.query('select * from ads_campaign_escrows')).rows[0];
    const actors = [randomUUID(), randomUUID()];
    for (const actor of actors) await pool.query("insert into users(id,email,status) values($1,'operator@example.test','ACTIVE')", [actor]);
    const authority = await clearanceFor(actors);
    async function clear(itemId: string) {
      await pool.query("update ads_promoter_settlement_items set hold_expires_at=now()-interval '1 second' where id=$1", [itemId]);
      const draft = await authority.prepare(actors[0], itemId, 'independent-clearance');
      return { draft, approve: () => authority.approve(actors[1], itemId, draft.draftId) };
    }
    const oldItem = (await pool.query('select * from ads_promoter_settlement_items')).rows[0];
    await (await clear(oldItem.id)).approve();
    const svc = new AdRejectionService(db, authority);
    const rejection = await svc.prepare(actors[0], escrow.id, f.promoter.id, 'retrospective-fraud');
    expect(rejection.recoverableUsdCents).toBe(5);
    await svc.approve(actors[1], escrow.id, f.promoter.id, rejection.draftId);
    expect((await pool.query('select balance_usd_cents from billing_wallets where user_id=$1', [f.publisher])).rows[0].balance_usd_cents).toBe(5);
    expect((await pool.query('select status from billing_transactions where id=$1', [oldItem.billing_transaction_id])).rows[0].status).toBe('completed');
    const [campaign] = await db.insert(schema.adsCampaigns).values({ advertiserId: owner, title: 'New funded generation', budgetUsdCents: 500,
      remainingBudgetUsdCents: 500, status: 'paused', ...currentApprovalFixture(), pricingVersion: 2, pricingModel: 'cpc' }).returning();
    await new CampaignEscrowService(db).change(owner, campaign.id, 'reserve', undefined, 'active');
    const [stack] = await db.insert(schema.adsCreativeStacks).values({ campaignId: campaign.id, name: 'Ad Stack #1', position: 1 }).returning();
    const [creative] = await db.insert(schema.adsCreatives).values({ campaignId: campaign.id, adStackId: stack.id, headline: 'Reviewed', destinationUrl: 'https://example.test', status: 'active', reviewStatus: 'approved' }).returning();
    const [placement] = await db.insert(schema.adsPlacements).values({ campaignId: campaign.id, creativeId: creative.id, promoterId: f.promoter.id, placementToken: randomUUID() }).returning();
    for (const [index, price] of [40_000_000n, 60_000_000n].entries()) {
      const [serve] = await db.insert(schema.adsServes).values({ campaignId: campaign.id, creativeId: creative.id, promoterId: f.promoter.id,
        placementId: placement.id, slotHandle: 'fixture', pricingModel: 'cpc', pricingVersion: 2, billingPriceNanos: price }).returning();
      await db.insert(schema.adsInteractions).values({ placementId: placement.id, promoterId: f.promoter.id, serveId: serve.id, type: 'click', verificationVersion: 2, isValid: true });
      await pool.query('select pg_sleep(0.01)');
      const batch = await f.svc.settle(campaign.id, randomUUID(), new Date());
      const item = (await pool.query('select * from ads_promoter_settlement_items where batch_id=$1', [batch.batchId])).rows[0];
      const review = await clear(item.id);
      if (index === 0) {
        await pool.query("create function fail_offset() returns trigger language plpgsql as $$ begin if new.type='internal_debit' then raise exception 'injected offset failure'; end if; return new; end $$");
        await pool.query('create trigger fail_offset before insert on billing_transactions for each row execute function fail_offset()');
        try {
          await expect(review.approve()).rejects.toThrow();
          expect((await pool.query('select recovered_amount_usd_cents from ads_promoter_penalties')).rows[0].recovered_amount_usd_cents).toBe('0');
        } finally { await pool.query('drop trigger fail_offset on billing_transactions'); await pool.query('drop function fail_offset()'); }
      }
      await Promise.all(Array.from({ length: 3 }, review.approve));
      expect((await pool.query('select balance_usd_cents from billing_wallets where user_id=$1', [f.publisher])).rows[0].balance_usd_cents).toBe(5);
      expect((await pool.query('select status from ads_promoter_penalties')).rows[0].status).toBe(index === 0 ? 'partially_recovered' : 'fully_recovered');
    }
    expect((await pool.query("select sum(amount_usd_cents)::int amount,count(*)::int count from billing_transactions where metadata::jsonb->>'kind'='funded_ad_recovery'")).rows[0]).toEqual({ amount: 5, count: 2 });
    expect((await pool.query('select clearance_status from ads_promoter_settlement_items where id=$1', [oldItem.id])).rows[0].clearance_status).toBe('clawed_back');
  });
  test('independent dismissal unfreezes settlement without money movement and permits a later new review', async () => {
    const f = await settlementFixture(); await f.add(); await f.svc.settle(f.campaign.id, randomUUID(), new Date());
    const escrow = (await pool.query('select * from ads_campaign_escrows')).rows[0];
    const actors = [randomUUID(), randomUUID()];
    for (const actor of actors) await pool.query("insert into users(id,email,status) values($1,'operator@example.test','ACTIVE')", [actor]);
    const svc = new AdRejectionService(db, await clearanceFor(actors));
    const draft = await svc.prepare(actors[0], escrow.id, f.promoter.id, 'suspected-fraud');
    await expect(svc.dismiss(actors[0], escrow.id, f.promoter.id, draft.draftId, 'self')).rejects.toThrow('Independent');
    await svc.dismiss(actors[1], escrow.id, f.promoter.id, draft.draftId, 'false-positive-investigation');
    await expect(svc.approve(actors[1], escrow.id, f.promoter.id, draft.draftId)).rejects.toThrow('dismissed');
    await f.add(); await f.svc.settle(f.campaign.id, randomUUID(), new Date());
    expect((await pool.query('select count(*)::int count from ads_settlement_claims')).rows[0].count).toBe(2);
    const next = await svc.prepare(actors[0], escrow.id, f.promoter.id, 'new-evidence');
    expect(next.draftId).not.toBe(draft.draftId);
    expect(await svc.read(actors[1], escrow.id, f.promoter.id)).toHaveLength(2);
    expect((await pool.query('select count(*)::int count from ads_settlement_rebates')).rows[0].count).toBe(0);
  });
  test('PLAN0104 points preview recomputes the cohort and leaves ledgers untouched', async () => {
    const f = await settlementFixture();
    const first = await f.add();
    const contributing = await f.add();
    await pool.query('create table reward_performance_receipts (event_id uuid primary key, user_id uuid, model text, payload jsonb)');
    await pool.query('create table reward_program_issues (source_ref text primary key, kind text, user_id uuid, points integer)');
    try {
      const { version, cpc } = require('../../../shared/src/rewards-performance-policy').canonicalPaidRewardLoops();
      await pool.query("update ads_interactions set is_valid=false where id=$1", [first.event.id]);
      await pool.query("insert into reward_performance_receipts values ($1,$3,'cpc',$4),($2,$3,'cpc',$4)",
        [first.event.id, contributing.event.id, f.publisher, {rateVersion: version}]);
      await pool.query("insert into reward_program_issues values ($1,'paid_loop',$2,$3)",
        ['paid-loop:' + contributing.event.id, f.publisher, cpc.points]);
      const window = { lower: '2020-01-01T00:00:00Z', upper: '2099-01-01T00:00:00Z' };
      const preview = await paidPointsCorrectionPreview(db, window);
      expect(preview).toEqual([{ promoterUserId: f.publisher, model: 'cpc', eligibleEvents: '1',
        issuedPoints: String(cpc.points), entitledPoints: '0', unsupportedPoints: String(cpc.points) }]);
      await pool.query('create table reward_points_correction_observations (id uuid default gen_random_uuid(), user_id uuid, model text, rate_version text, eligible_events bigint, issued_points bigint, entitled_points bigint, unsupported_points bigint, created_at timestamptz default clock_timestamp())');
      await Promise.all([
        recordPaidPointsCorrectionObservations(db, window),
        recordPaidPointsCorrectionObservations(db, window),
      ]);
      expect((await pool.query('select count(*)::int as count from reward_points_correction_observations')).rows[0].count).toBe(1);
      expect((await pool.query('select count(*)::int as count from reward_program_issues')).rows[0].count).toBe(1);
    } finally {
      await pool.query('drop table if exists reward_points_correction_observations, reward_program_issues, reward_performance_receipts');
    }
  });

  test('PLAN0104 audit windows checkpoint and catch up without financial writes', async () => {
    const start = '2026-01-01T00:00:00Z';
    const now = Date.parse('2026-01-01T12:00:00Z');
    for (let run = 0; run < 3; run++) await runClickAuditWindows(db, start, now);
    await runClickAuditWindows(db, start, now);
    const result = await pool.query('select audit_level, status, notes from ads_deep_audit_runs order by run_number');
    expect(result.rows).toHaveLength(9);
    for (const row of result.rows) {
      expect(row.status).toBe('completed');
      expect(JSON.parse(row.notes).mode).toBe('report-only');
    }
    expect((await pool.query("select count(*)::int as count from billing_transactions where type='ads_spend'")).rows[0].count).toBe(0);
  });

  test('PLAN0104 CPC continuity prevents cross-serve debits and allows unknown history', async () => {
    const f = await settlementFixture();
    const key = 'a'.repeat(64);
    const first = await f.add(2, key);
    const repeat = await f.add(2, key);
    const unknown = await f.add();
    const invalidUnknown = await f.add(0);
    const otherVisitor = await f.add(2, 'b'.repeat(64));
    const end = new Date();
    const requests = await Promise.all([
      f.svc.settle(f.campaign.id, randomUUID(), end),
      f.svc.settle(f.campaign.id, randomUUID(), end),
    ]);
    expect(requests.reduce((total, result) => total + result.billedUsdCents, 0)).toBe(30);
    const claims = await pool.query('select interaction_id from ads_settlement_claims');
    expect(claims.rows.map(row => row.interaction_id).sort())
      .toEqual([first.event.id, unknown.event.id, otherVisitor.event.id].sort());
    expect(claims.rows.map(row => row.interaction_id)).not.toContain(repeat.event.id);
    expect(claims.rows.map(row => row.interaction_id)).not.toContain(invalidUnknown.event.id);

    const anchor = '2026-01-01T00:00:00Z';
    await pool.query('update ads_interactions set created_at=$1 where id=$2', [anchor, first.event.id]);
    await pool.query('update ads_interactions set created_at=$1::timestamptz + interval \'2160 hours\' where id=$2',
      [anchor, repeat.event.id]);
    await pool.query('update ads_serves set served_at=$1::timestamptz + interval \'2160 hours\' where id=$2',
      [anchor, repeat.serve.id]);
    await pool.query("update billing_transactions set created_at=$1 where type='internal_debit'", [anchor]);
    const boundary = await f.svc.settle(f.campaign.id, randomUUID(), new Date());
    expect(boundary.billedUsdCents).toBe(10);
  });

  test('funded settlement races claim a serve once and hold publisher earnings outside available balance',async()=>{
    const f=await settlementFixture();const {serve}=await f.add();
    await db.insert(schema.adsInteractions).values({placementId:f.placement.id,promoterId:f.promoter.id,serveId:serve.id,type:'click',verificationVersion:2,isValid:true});
    const request=randomUUID(),end=new Date(Date.now());
    await Promise.all(Array.from({length:4},()=>f.svc.settle(f.campaign.id,request,end)));
    expect((await f.svc.settle(f.campaign.id.toUpperCase(),request.toUpperCase(),end)).replayed).toBe(true);
    expect((await pool.query('select count(*)::int count from ads_settlement_claims')).rows[0].count).toBe(1);
    expect((await pool.query('select consumed_usd_cents from ads_campaign_escrows')).rows[0].consumed_usd_cents).toBe('10');
    const wallet=(await pool.query('select * from billing_wallets where user_id=$1',[owner])).rows[0];expect(wallet.locked_usd_cents).toBe(990);expect(wallet.balance_usd_cents).toBe(1000);
    expect((await pool.query('select count(*)::int count from billing_wallets where user_id=$1',[f.publisher])).rows[0].count).toBe(0);
    const item=(await pool.query('select * from ads_promoter_settlement_items')).rows[0];expect(item.earned_usd_cents).toBe('5');expect(item.status).toBe('pending');expect(item.clearance_status).toBe('pending');
    expect(item.hold_expires_at.getTime()-item.created_at.getTime()).toBeGreaterThan(71*3600000);
    await f.svc.settle(f.campaign.id,randomUUID(),new Date());expect((await pool.query('select consumed_usd_cents from ads_campaign_escrows')).rows[0].consumed_usd_cents).toBe('10');
  });
  test('CPM fractions survive batch boundaries and only whole cents consume escrow',async()=>{
    const f=await settlementFixture(5_000_000n,'cpm');await f.add();
    await f.svc.settle(f.campaign.id,randomUUID(),new Date());
    expect((await pool.query('select consumed_usd_cents from ads_campaign_escrows')).rows[0].consumed_usd_cents).toBe('0');
    expect((await pool.query('select carry_nanos from ads_settlement_carries')).rows[0].carry_nanos).toBe('5000000');
    await f.add();await f.svc.settle(f.campaign.id,randomUUID(),new Date());
    expect((await pool.query('select consumed_usd_cents from ads_campaign_escrows')).rows[0].consumed_usd_cents).toBe('1');
    expect((await pool.query('select carry_nanos from ads_settlement_carries')).rows[0].carry_nanos).toBe('0');
  });
  test('unproven legacy events cannot settle and injected receipt failure rolls all claims and funds back',async()=>{
    const f=await settlementFixture();await f.add(0);await f.svc.settle(f.campaign.id,randomUUID(),new Date());
    expect((await pool.query('select count(*)::int count from ads_settlement_claims')).rows[0].count).toBe(0);
    await f.add();
    await pool.query("create function reject_ad_receipt() returns trigger language plpgsql as $$ begin if new.type='ads_spend' then raise exception 'injected spend failure'; end if; return new; end $$");
    await pool.query('create trigger fail_ad_receipt before insert on billing_transactions for each row execute function reject_ad_receipt()');
    try {await expect(f.svc.settle(f.campaign.id,randomUUID(),new Date())).rejects.toThrow();
      expect((await pool.query('select count(*)::int count from ads_settlement_claims')).rows[0].count).toBe(0);
      expect((await pool.query('select consumed_usd_cents from ads_campaign_escrows')).rows[0].consumed_usd_cents).toBe('0');}
    finally {await pool.query('drop trigger fail_ad_receipt on billing_transactions');await pool.query('drop function reject_ad_receipt()');}
    await f.svc.settle(f.campaign.id,randomUUID(),new Date());expect((await pool.query('select count(*)::int count from ads_settlement_claims')).rows[0].count).toBe(1);
  });
  test('72-hour clearance needs independent active operators and concurrent approvals credit once',async()=>{
    const f=await settlementFixture();await f.add();await f.svc.settle(f.campaign.id,randomUUID(),new Date());
    const item=(await pool.query('select * from ads_promoter_settlement_items')).rows[0];
    const preparer=randomUUID(),reviewer=randomUUID();
    for(const actor of [preparer,reviewer])await pool.query("insert into users(id,email,status) values($1,'operator@example.test','ACTIVE')",[actor]);
    const svc=await clearanceFor([preparer,reviewer,owner,f.publisher]);
    await expect(svc.prepare(preparer,item.id,'audit-evidence')).rejects.toThrow('72-hour');
    await pool.query("update ads_promoter_settlement_items set hold_expires_at=now()-interval '1 second' where id=$1",[item.id]);
    await expect(svc.prepare(owner,item.id,'audit-evidence')).rejects.toThrow('beneficiaries');
    const draft=await svc.prepare(preparer,item.id,'audit-evidence');
    await expect(svc.read(randomUUID(),item.id)).rejects.toThrow('permission');
    expect((await svc.read(reviewer,item.id.toUpperCase())).review?.draftId).toBe(draft.draftId);
    await expect(svc.prepare(reviewer,item.id,'replacement')).rejects.toThrow('immutable');
    await expect(svc.approve(preparer.toUpperCase(),item.id,draft.draftId)).rejects.toThrow('Independent');
    await pool.query("update users set status='SUSPENDED' where id=$1",[preparer]);
    await expect(svc.approve(reviewer,item.id,draft.draftId)).rejects.toThrow('permission');
    await pool.query("update users set status='ACTIVE' where id=$1",[preparer]);
    const approvals = await Promise.allSettled(Array.from({length:4},()=>svc.approve(reviewer,item.id,draft.draftId)));
    expect(approvals.map(result => result.status)).toEqual(Array(4).fill('fulfilled'));
    const wallet=(await pool.query('select * from billing_wallets where user_id=$1',[f.publisher])).rows[0];expect(wallet.balance_usd_cents).toBe(5);expect(wallet.version).toBe(1);
    expect((await pool.query('select clearance_status from ads_promoter_settlement_items')).rows[0].clearance_status).toBe('cleared');
    expect((await pool.query('select total_credited_usd_cents from ads_settlement_batches where id=$1',[item.batch_id])).rows[0].total_credited_usd_cents).toBe('5');
  });
  test('clean earnings are released once after 72 hours; suspended, held or invalid ones wait for people with a reason',async()=>{
    const f=await settlementFixture();const {event}=await f.add();await f.svc.settle(f.campaign.id,randomUUID(),new Date());
    const item=(await pool.query('select * from ads_promoter_settlement_items')).rows[0],reviewer=randomUUID(),stranger=randomUUID();
    for(const actor of [reviewer,stranger])await pool.query("insert into users(id,email,status) values($1,'reviewer@example.test','ACTIVE')",[actor]);
    const svc=await clearanceFor([reviewer]),worker=new AdClearanceWorker(svc),again=()=>pool.query("update billing_provider_events set raw_payload=raw_payload||'{\"checkedAt\":\"2020-01-01T00:00:00Z\"}' where event_type='internal.ad.auto_check'");
    const paid=async()=>(await pool.query('select balance_usd_cents from billing_wallets where user_id=$1',[f.publisher])).rows[0]?.balance_usd_cents??0;
    await worker.tick();expect(await svc.dueForRelease()).toEqual([]);expect(await paid()).toBe(0);
    await pool.query("update ads_promoter_settlement_items set hold_expires_at=now()-interval '1 second'");
    await pool.query('update ads_promoters set is_suspended=true');await worker.tick();expect(await paid()).toBe(0);
    expect((await svc.needsReview(reviewer)).items).toMatchObject([{itemId:item.id,reason:'promoter_suspended',earnedUsdCents:5,yours:false,rejection:null}]);
    await expect(svc.needsReview(stranger)).rejects.toThrow('permission');
    expect(await svc.dueForRelease()).toEqual([]);await again();expect(await svc.dueForRelease()).toEqual([item.id]);
    await pool.query('update ads_promoters set is_suspended=false');await pool.query('update ads_interactions set is_valid=false where id=$1',[event.id]);
    await worker.tick();expect(await paid()).toBe(0);expect((await svc.needsReview(reviewer)).items[0].reason).toBe('invalid_clicks');
    await pool.query('update ads_interactions set is_valid=true where id=$1',[event.id]);await again();
    const [site]=await db.insert(schema.adsPromoterWebsites).values({promoterId:f.promoter.id,url:'https://held.example.test',domain:'held.example.test',verificationToken:randomUUID(),verificationMethod:'dns_txt',verificationStatus:'verified',isSuspended:true}).returning();
    await pool.query('update ads_placements set website_id=$1 where id=$2',[site.id,f.placement.id]);await worker.tick();expect(await paid()).toBe(0);expect((await svc.needsReview(reviewer)).items[0].reason).toBe('website_suspended');
    await pool.query('update ads_promoter_websites set is_suspended=false');await again();
    const results=await Promise.all(Array.from({length:4},()=>svc.releaseAutomatically(item.id)));expect(results.filter(r=>r==='cleared')).toHaveLength(1);await worker.tick();
    expect(await paid()).toBe(5);expect((await svc.needsReview(reviewer)).items).toEqual([]);
    expect(JSON.parse((await pool.query('select metadata from billing_transactions where id=$1',[item.billing_transaction_id])).rows[0].metadata).clearance).toMatchObject({preparedBy:'automatic',reviewedBy:'automatic',evidenceId:'automatic-fraud-checks'});
  });
  test('an earning people already started to review is left to them',async()=>{
    const f=await settlementFixture();await f.add();await f.svc.settle(f.campaign.id,randomUUID(),new Date());
    const item=(await pool.query('select * from ads_promoter_settlement_items')).rows[0],reviewer=randomUUID();await pool.query("insert into users(id,email,status) values($1,'r@example.test','ACTIVE')",[reviewer]);
    await pool.query("update ads_promoter_settlement_items set hold_expires_at=now()-interval '1 second'");const svc=await clearanceFor([reviewer]);await svc.prepare(reviewer,item.id,'looking at it');
    expect(await svc.dueForRelease()).toEqual([]);expect(await svc.releaseAutomatically(item.id)).toBe('skipped');expect((await pool.query('select count(*)::int n from billing_wallets where user_id=$1',[f.publisher])).rows[0].n).toBe(0);
    await pool.query("update platform_user_role_grants set state='revoked'");await expect(svc.read(reviewer,item.id)).rejects.toThrow('permission');
  });
  test('clearance receipt failure rolls publisher credit back and invalidated claims prevent release',async()=>{
    const f=await settlementFixture();const {event}=await f.add();await f.svc.settle(f.campaign.id,randomUUID(),new Date());
    const item=(await pool.query('select * from ads_promoter_settlement_items')).rows[0];
    const preparer=randomUUID(),reviewer=randomUUID();for(const actor of [preparer,reviewer])await pool.query("insert into users(id,email,status) values($1,'reviewer@example.test','ACTIVE')",[actor]);
    const svc=await clearanceFor([preparer,reviewer]);
    await pool.query("update ads_promoter_settlement_items set hold_expires_at=now()-interval '1 second' where id=$1",[item.id]);
    const draft=await svc.prepare(preparer,item.id,'verified-report');
    await pool.query('update ads_interactions set is_valid=false where id=$1',[event.id]);
    await expect(svc.approve(reviewer,item.id,draft.draftId)).rejects.toThrow('fraud reconciliation');
    await pool.query('update ads_interactions set is_valid=true where id=$1',[event.id]);
    await pool.query("create function reject_clearance() returns trigger language plpgsql as $$ begin if new.type='ads_earning' and new.status='completed' then raise exception 'injected clearance failure'; end if; return new; end $$");
    await pool.query('create trigger fail_clearance before update on billing_transactions for each row execute function reject_clearance()');
    try {await expect(svc.approve(reviewer,item.id,draft.draftId)).rejects.toThrow();expect((await pool.query('select count(*)::int count from billing_wallets where user_id=$1',[f.publisher])).rows[0].count).toBe(0);}
    finally {await pool.query('drop trigger fail_clearance on billing_transactions');await pool.query('drop function reject_clearance()');}
    await svc.approve(reviewer,item.id,draft.draftId);expect((await pool.query('select balance_usd_cents from billing_wallets where user_id=$1',[f.publisher])).rows[0].balance_usd_cents).toBe(5);
  });
  test('concurrent connections and service instances credit one intent exactly once', async()=>{
    const row=await intent();await Promise.all(Array.from({length:8},()=>service().completeSuccessfulFunding(row.id,proof(row))));
    const wallet=(await pool.query('select * from billing_wallets')).rows[0];expect(wallet.balance_usd_cents).toBe(500);expect(wallet.version).toBe(1);
    const receipt=(await pool.query('select * from billing_transactions')).rows[0];expect(receipt.idempotency_key).toBe('wallet-fund:v2:'+row.id);expect(receipt.balance_before_usd_cents).toBe(0);expect(receipt.balance_after_usd_cents).toBe(500);
  },30000);
  test('different funding intents serialize on one owner wallet',async()=>{
    const rows=await Promise.all([intent(),intent()]);await Promise.all(rows.map(row=>service().completeSuccessfulFunding(row.id,proof(row))));const wallet=(await pool.query('select * from billing_wallets')).rows[0];expect(wallet.balance_usd_cents).toBe(1000);expect(wallet.version).toBe(2);
  });
  test('receipt storage failure rolls back the wallet and retry credits once',async()=>{
    const row=await intent();await pool.query("create function reject_receipt() returns trigger language plpgsql as $$ begin if new.status='completed' then raise exception 'injected receipt failure'; end if; return new; end $$");
    await pool.query('create trigger fail_receipt before update on billing_transactions for each row execute function reject_receipt()');
    try {await expect(service().completeSuccessfulFunding(row.id,proof(row))).rejects.toThrow();expect((await pool.query('select count(*)::int count from billing_wallets')).rows[0].count).toBe(0);expect((await pool.query('select status from billing_transactions')).rows[0].status).toBe('pending');}
    finally {await pool.query('drop trigger fail_receipt on billing_transactions');await pool.query('drop function reject_receipt()');}
    await service().completeSuccessfulFunding(row.id,proof(row));expect((await pool.query('select balance_usd_cents from billing_wallets')).rows[0].balance_usd_cents).toBe(500);
  });
  test('database reference uniqueness rejects a second intent independently of application checks',async()=>{
    const row=await intent();await expect(pool.query("insert into billing_transactions(user_id,type,status,amount_usd_cents,reference) values($1,'wallet_fund','pending',500,$2)",[owner,row.reference])).rejects.toMatchObject({code:'23505'});
  });
  test('concurrent initialization across instances calls provider only once',async()=>{
    const psp=provider(),requestId=randomUUID();const settled=await Promise.allSettled(Array.from({length:6},()=>service(psp).initializeFunding({userId:owner,userEmail:'owner@example.test',requestId,amountUsd:5})));
    expect(settled.every(item=>item.status==='fulfilled')).toBe(true);const results=settled.map(item=>(item as PromiseFulfilledResult<any>).value);
    expect(psp.initializeTransaction).toHaveBeenCalledTimes(1);expect(new Set(results.map(row=>row.reference)).size).toBe(1);expect((await pool.query('select count(*)::int count from billing_transactions')).rows[0].count).toBe(1);expect(await service(psp).recoverFundingRequest(owner,requestId)).toMatchObject({checkoutReady:true});
  });
  test('PLAN0116 funding completion and replay preserve the applied FX rate', async () => {
    const wallet = service();
    const checkout = await wallet.initializeFunding({
      userId: owner, userEmail: 'owner@example.test', requestId: randomUUID(), amountUsd: 5,
    });
    const [row] = await db.select().from(schema.billingTransactions).where(eq(schema.billingTransactions.reference, checkout.reference));
    expect(row).toMatchObject({ exchangeRateId: rateId, exchangeRateNumeric: '100.000000', amountNgnKobo: 50000 });
    await wallet.completeSuccessfulFunding(row.id, proof(row));
    await wallet.completeSuccessfulFunding(row.id, proof(row));
    const [saved] = await db.select().from(schema.billingTransactions).where(eq(schema.billingTransactions.id, row.id));
    expect(saved).toMatchObject({ status: 'completed', exchangeRateNumeric: row.exchangeRateNumeric, amountNgnKobo: row.amountNgnKobo });
    expect((await pool.query('select balance_usd_cents from billing_wallets')).rows[0].balance_usd_cents).toBe(500);
  });
  test('provider ambiguity persists across a new service instance without replay',async()=>{
    const psp=provider();psp.initializeTransaction.mockRejectedValue(Error('lost provider response'));const requestId=randomUUID();await expect(service(psp).initializeFunding({userId:owner,userEmail:'owner@example.test',requestId,amountUsd:5})).rejects.toThrow();
    expect(await service(psp).initializeFunding({userId:owner,userEmail:'owner@example.test',requestId,amountUsd:5})).toMatchObject({checkoutReady:false,status:'pending'});expect(psp.initializeTransaction).toHaveBeenCalledTimes(1);
  });
  /** Paystack stand-in shared by several service copies. `status` is what a lookup says. */
  function cardProvider(status = 'success') {
    const sent = new Map<string, any>();
    const psp: any = { ...provider(), status, verifyWebhookSignature: async () => true,
      chargeAuthorization: jest.fn(async (input: any) => { sent.set(input.reference, input); await new Promise(done => setTimeout(done, 50)); return { reference: input.reference, status: psp.status }; }),
      paid: (reference: string) => { const input = sent.get(reference); return { reference, status: 'success', currency: 'NGN', domain: 'test', amount: input.amountKobo, metadata: input.metadata, customer: { email: input.email } }; },
      verifyTransaction: jest.fn(async (reference: string) => { if (psp.status === 'lost') throw Error('no answer'); return { ...psp.paid(reference), status: psp.status }; }) };
    return psp;
  }
  const saveCard = async (userId = owner) => (await db.insert(schema.billingSavedCards).values({ userId, provider: 'paystack', providerToken: 'AUTH_fixture', signature: 'SIG_' + randomUUID(), last4: '4081', expMonth: '12', expYear: '2099', cardBrand: 'visa', billingEmail: 'owner@example.test' }).returning())[0].id as string;
  const cardFunding = (savedCardId: string, requestId: string = randomUUID(), amountUsd = 5) => ({ userId: owner, userEmail: 'owner@example.test', requestId, amountUsd, savedCardId });
  const balanceNow = async () => (await pool.query('select balance_usd_cents, version from billing_wallets where user_id=$1', [owner])).rows[0];
  test('PLAN0219 a saved card is charged and credited once across service copies, a lookup and the notice', async () => {
    const psp = cardProvider(), input = cardFunding(await saveCard());
    const settled = await Promise.all(Array.from({ length: 8 }, () => service(psp).initializeFunding(input)));
    const { reference } = settled[0], notice = JSON.stringify({ event: 'charge.success', data: psp.paid(reference) });
    await Promise.all([service(psp).verifyFunding(reference, owner), ...[1, 2].map(() => new WebhooksService(db, psp, service(psp)).handlePaystackWebhook(notice, 'fixture'))]);
    expect(psp.chargeAuthorization).toHaveBeenCalledTimes(1); expect(new Set(settled.map(row => row.reference)).size).toBe(1);
    expect(await balanceNow()).toEqual({ balance_usd_cents: 500, version: 1 });
    expect(JSON.stringify((await pool.query('select * from billing_transactions')).rows)).not.toContain('AUTH_fixture');
  });
  test('PLAN0219 two different requests at once on one card charge it once while the first is unclear', async () => {
    const psp = cardProvider('lost'), card = await saveCard();
    const settled = await Promise.allSettled([service(psp).initializeFunding(cardFunding(card)), service(psp).initializeFunding(cardFunding(card))]);
    expect(settled.map(item => item.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((settled.find(item => item.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ response: { code: 'SAVED_CARD_BUSY' } });
    expect(psp.chargeAuthorization).toHaveBeenCalledTimes(1);
    const { reference } = (settled.find(item => item.status === 'fulfilled') as PromiseFulfilledResult<any>).value;
    psp.status = 'success'; await Promise.all([1, 2, 3].map(() => service(psp).verifyFunding(reference, owner)));
    expect(psp.chargeAuthorization).toHaveBeenCalledTimes(1); expect(await balanceNow()).toEqual({ balance_usd_cents: 500, version: 1 });
  });
  test('PLAN0219 another person\'s card is refused with nothing saved or charged', async () => {
    const other = randomUUID(); await pool.query('insert into users(id,email,status,is_email_verified) values($1,$2,$3,true)', [other, 'other@example.test', 'ACTIVE']);
    const psp = cardProvider(); await expect(service(psp).initializeFunding(cardFunding(await saveCard(other)))).rejects.toMatchObject({ response: { code: 'SAVED_CARD_UNAVAILABLE' } });
    expect(psp.chargeAuthorization).not.toHaveBeenCalled(); expect((await pool.query('select count(*)::int n from billing_transactions')).rows[0].n).toBe(0);
  });
  test('PLAN0219 a declined card is failed without a credit and does not use up the daily limit', async () => {
    const psp = cardProvider('failed'), card = await saveCard();
    for (let i = 0; i < 3; i++) expect(await service(psp).initializeFunding(cardFunding(card, randomUUID(), 1000))).toMatchObject({ status: 'failed' });
    expect(await balanceNow()).toBeUndefined();
    psp.status = 'success'; for (let i = 0; i < 2; i++) await service(psp).initializeFunding(cardFunding(card, randomUUID(), 1000));
    await expect(service(psp).initializeFunding(cardFunding(card))).rejects.toMatchObject({ response: { code: 'FUNDING_LIMIT' } });
    expect((await balanceNow()).balance_usd_cents).toBe(200000);
  });
  test('held real advisory lock times out without money writes',async()=>{
    const row=await intent(),connection=await pool.connect();await connection.query('begin');await connection.query('select pg_advisory_xact_lock(hashtextextended($1,0))',['wallet-fund:'+row.id]);
    try {await expect(service().completeSuccessfulFunding(row.id,proof(row))).rejects.toThrow();expect((await pool.query('select count(*)::int count from billing_wallets')).rows[0].count).toBe(0);} finally {await connection.query('rollback');connection.release();}
  },15000);
  const hash = (value:string) => createHash('sha256').update(value).digest('hex');
  const tokens = () => new TokensService(db,new JwtService());
  async function seedSession() {
    const appId=randomUUID(),familyId=randomUUID(),raw='fixture-'+randomUUID();
    await pool.query('insert into apps(id) values($1)',[appId]);
    await db.insert(schema.refreshTokens).values({userId:owner,appId,familyId,tokenHash:hash(raw),deviceFingerprint:'fixture-device',expiresAt:new Date(Date.now()+86400_000)});
    return {raw,appId,familyId};
  }
  async function liveTokens(familyId:string) {return (await pool.query('select * from refresh_tokens where family_id=$1 and revoked_at is null',[familyId])).rows;}
  test('concurrent refresh issues one successor and returns bounded collisions to losers',async()=>{
    const session=await seedSession();const results=await Promise.allSettled(Array.from({length:6},()=>tokens().rotateRefreshToken(session.raw)));
    expect(results.filter(item=>item.status==='fulfilled')).toHaveLength(1);
    for(const item of results)if(item.status==='rejected')expect(item.reason.getStatus()).toBe(409);
    expect(await liveTokens(session.familyId)).toHaveLength(1);expect((await pool.query('select count(*)::int count from refresh_tokens')).rows[0].count).toBe(2);
    expect((await liveTokens(session.familyId))[0]).toMatchObject({app_id:session.appId,device_fingerprint:'fixture-device'});
  });
  test('PLAN0184 rotation uses six round trips and stores the same successor',async()=>{
    const session=await seedSession();const sent:string[]=[];const client=await pool.connect();const proto=Object.getPrototypeOf(client);const original=proto.query;client.release();
    const spy=jest.spyOn(proto,'query').mockImplementation(function(this:any,...args:any[]){sent.push(typeof args[0]==='string'?args[0]:args[0].text);return original.apply(this,args);});
    let timing:any;try {await tokens().rotateRefreshToken(session.raw,undefined,value=>{timing=value;});} finally {spy.mockRestore();}
    expect(sent).toHaveLength(6);expect(sent[0]).toContain('begin');expect(sent[2]).toContain('pg_advisory_xact_lock');expect(sent[5]).toBe('commit');
    expect(Object.keys(timing).sort()).toEqual(['connect','lock','queries','total']);
    const [successor]=await liveTokens(session.familyId);expect(successor).toMatchObject({user_id:owner,app_id:session.appId,device_fingerprint:'fixture-device'});
    const days=(successor.expires_at.getTime()-Date.now())/86400_000;expect(days).toBeGreaterThan(29.9);expect(days).toBeLessThanOrEqual(30);
    const old=(await pool.query('select revoked_at from refresh_tokens where token_hash=$1',[hash(session.raw)])).rows[0];expect(Math.abs(old.revoked_at.getTime()-Date.now())).toBeLessThan(10_000);
  });
  test('PLAN0184 a session revoked outside the family lock during rotation gets no successor',async()=>{
    const session=await seedSession(),blocker=await pool.connect();
    try {
      await blocker.query('begin');await blocker.query('update refresh_tokens set revoked_at=now() where user_id=$1',[owner]);
      const attempt=tokens().rotateRefreshToken(session.raw).then(()=>'issued',error=>error.getStatus?.());
      const waiting="select count(*)::int count from pg_stat_activity where wait_event_type='Lock' and query like '%with retired%' and pid<>pg_backend_pid()";
      const deadline=Date.now()+4000;while((await pool.query(waiting)).rows[0].count===0){if(Date.now()>deadline)throw Error('Rotation never reached the save');await new Promise(done=>setTimeout(done,20));}
      await blocker.query('commit');expect(await attempt).toBe(401);
    } finally {await blocker.query('rollback');blocker.release();}
    expect(await liveTokens(session.familyId)).toHaveLength(0);expect((await pool.query('select count(*)::int count from refresh_tokens')).rows[0].count).toBe(1);
  },15000);
  test('concurrent logout and rotation leave no live descendant regardless of winner',async()=>{
    const session=await seedSession();const results=await Promise.allSettled([tokens().rotateRefreshToken(session.raw),tokens().revokeRefreshToken(session.raw,owner)]);
    expect(results[1].status).toBe('fulfilled');expect(await liveTokens(session.familyId)).toHaveLength(0);
  });
  test('refresh insert failure rolls back consumption so explicit retry can rotate',async()=>{
    const session=await seedSession();await pool.query("create function reject_refresh_insert() returns trigger language plpgsql as $$ begin raise exception 'injected token insert failure'; end $$");await pool.query('create trigger reject_refresh before insert on refresh_tokens for each row execute function reject_refresh_insert()');
    try {await expect(tokens().rotateRefreshToken(session.raw)).rejects.toThrow();expect(await liveTokens(session.familyId)).toHaveLength(1);}
    finally {await pool.query('drop trigger reject_refresh on refresh_tokens');await pool.query('drop function reject_refresh_insert()');}
    await tokens().rotateRefreshToken(session.raw);expect(await liveTokens(session.familyId)).toHaveLength(1);
  });
  test('late replay commits family revocation and does not revoke another family',async()=>{
    const session=await seedSession(),other=await seedSession();await tokens().rotateRefreshToken(session.raw);
    await pool.query("update refresh_tokens set revoked_at=now()-interval '11 seconds' where token_hash=$1",[hash(session.raw)]);
    await expect(tokens().rotateRefreshToken(session.raw)).rejects.toMatchObject({status:401});
    expect(await liveTokens(session.familyId)).toHaveLength(0);expect(await liveTokens(other.familyId)).toHaveLength(1);
  });
  test('suspended account revocation commits, foreign-owner logout cannot revoke',async()=>{
    const session=await seedSession();await expect(tokens().revokeRefreshToken(session.raw,randomUUID())).rejects.toMatchObject({status:401});expect(await liveTokens(session.familyId)).toHaveLength(1);
    await pool.query("update users set status='SUSPENDED' where id=$1",[owner]);await expect(tokens().rotateRefreshToken(session.raw)).rejects.toMatchObject({status:401});expect(await liveTokens(session.familyId)).toHaveLength(0);
  });
  test('refresh and logout respect real advisory lock timeout without consuming tokens',async()=>{
    const session=await seedSession(),connection=await pool.connect();await connection.query('begin');await connection.query('select pg_advisory_xact_lock(hashtextextended($1,0))',['crimfig-refresh:'+session.familyId]);
    try {const results=await Promise.allSettled([tokens().rotateRefreshToken(session.raw),tokens().revokeRefreshToken(session.raw,owner)]);expect(results.every(item=>item.status==='rejected')).toBe(true);expect(await liveTokens(session.familyId)).toHaveLength(1);}
    finally {await connection.query('rollback');connection.release();}
  },15000);
  function currentApprovalFixture() {
    const submissionId = randomUUID();
    return {
      moderationStatus: 'approved' as const, contentRevision: 1, approvedRevision: 1,
      currentSubmissionId: submissionId, approvedSubmissionId: submissionId,
    };
  }
  async function campaign(balance=2000) {
    const [row]=await db.insert(schema.adsCampaigns).values({advertiserId:owner,title:'Fixture',budgetUsdCents:1000,remainingBudgetUsdCents:1000,status:'paused',...currentApprovalFixture()}).returning();
    await db.insert(schema.billingWallets).values({userId:owner,balanceUsdCents:balance});return row;
  }
  const escrow = () => new CampaignEscrowService(db);
  test('PLAN0099 Trash and Restore serialize without posting a ledger entry', async () => {
    const [draft] = await db.insert(schema.adsCampaigns).values({
      advertiserId:owner, title:'Trash fixture', budgetUsdCents:1000, remainingBudgetUsdCents:1000,
      status:'draft', moderationStatus:'draft',
    }).returning();
    await expect(escrow().change(randomUUID(),draft.id,'release',undefined,'trash')).rejects.toMatchObject({status:404});
    const trash = await Promise.all(Array.from({length:4},()=>escrow().change(owner,draft.id,'release',undefined,'trash')));
    expect(trash.every(result=>result.campaign.status==='trash' && result.operationId===null)).toBe(true);
    await expect(escrow().change(owner,draft.id,'release',undefined,'paused')).rejects.toMatchObject({status:409});
    const restored = await Promise.all(Array.from({length:4},()=>escrow().change(owner,draft.id,'release',undefined,'draft')));
    expect(restored.every(result=>result.campaign.status==='draft' && result.operationId===null)).toBe(true);
    expect((await pool.query('select status, moderation_status from ads_campaigns where id=$1',[draft.id])).rows[0]).toEqual({status:'draft',moderation_status:'draft'});
    expect((await pool.query('select count(*)::int n from billing_transactions')).rows[0].n).toBe(0);
  });
  test('concurrent owner activations commit one debit, escrow and campaign status',async()=>{
    const row=await campaign();const results=await Promise.allSettled(Array.from({length:6},()=>escrow().change(owner,row.id,'reserve',undefined,'active')));
    expect(results.every(item=>item.status==='fulfilled')).toBe(true);expect((await pool.query('select balance_usd_cents from billing_wallets')).rows[0].balance_usd_cents).toBe(1000);
    expect((await pool.query('select count(*)::int count from ads_campaign_escrows')).rows[0].count).toBe(1);expect((await pool.query('select status from ads_campaigns')).rows[0].status).toBe('active');expect((await pool.query('select count(*)::int count from billing_transactions')).rows[0].count).toBe(1);
    await Promise.all(Array.from({length:4},()=>escrow().change(owner,row.id,'release',undefined,'paused')));expect((await pool.query('select balance_usd_cents from billing_wallets')).rows[0].balance_usd_cents).toBe(2000);expect((await pool.query('select count(*)::int count from billing_transactions')).rows[0].count).toBe(2);
  });
  test('competing campaigns cannot overdraw one advertiser wallet',async()=>{
    const first=await campaign(1500);const [second]=await db.insert(schema.adsCampaigns).values({advertiserId:owner,title:'Second fixture',budgetUsdCents:1000,remainingBudgetUsdCents:1000,status:'paused',...currentApprovalFixture()}).returning();
    const results=await Promise.allSettled([first,second].map(row=>escrow().change(owner,row.id,'reserve',undefined,'active')));expect(results.filter(item=>item.status==='fulfilled')).toHaveLength(1);expect((await pool.query('select balance_usd_cents from billing_wallets')).rows[0].balance_usd_cents).toBe(500);expect((await pool.query('select count(*)::int count from ads_campaign_escrows')).rows[0].count).toBe(1);
  });
  test('campaign write failure rolls back debit, escrow and receipt together',async()=>{
    const row=await campaign();await pool.query("create function reject_campaign_status() returns trigger language plpgsql as $$ begin if new.status='active' then raise exception 'injected status failure'; end if; return new; end $$");await pool.query('create trigger reject_campaign before update on ads_campaigns for each row execute function reject_campaign_status()');
    try {await expect(escrow().change(owner,row.id,'reserve',undefined,'active')).rejects.toThrow();expect((await pool.query('select balance_usd_cents from billing_wallets')).rows[0].balance_usd_cents).toBe(2000);expect((await pool.query('select count(*)::int count from ads_campaign_escrows')).rows[0].count).toBe(0);expect((await pool.query('select count(*)::int count from billing_transactions')).rows[0].count).toBe(0);}
    finally {await pool.query('drop trigger reject_campaign on ads_campaigns');await pool.query('drop function reject_campaign_status()');}
  });

  const withdrawalLedger = () => new WithdrawalLedgerService(db, { paymentDomain: () => 'test' } as any, realRates());
  async function withdrawalFixture() {
    const reference = 'withdrawal_' + randomUUID().replace(/-/g, '');
    const [bank] = await db.insert(schema.billingBankAccounts).values({userId:owner,bankName:'Test Bank',bankCode:'000',accountNumber:'0000000000',accountName:'Synthetic Test',isVerified:true,recipientCode:'RCP_fixture'}).returning();
    const [receipt] = await db.insert(schema.billingTransactions).values({userId:owner,type:'wallet_withdraw',status:'pending',provider:'paystack',reference,amountUsdCents:500,amountNgnKobo:50000,exchangeRateId:rateId,metadata:JSON.stringify({withdrawalVersion:2,domain:'test',recipientCode:'RCP_fixture',bankAccountId:bank.id})}).returning();
    await db.insert(schema.billingWithdrawalRequests).values({userId:owner,amountUsdCents:500,amountNgnKobo:50000,exchangeRateId:rateId,bankAccountId:bank.id,transactionId:receipt.id,paystackTransferReference:reference,status:'processing'});
    await db.insert(schema.billingWallets).values({userId:owner,balanceUsdCents:100,lockedUsdCents:1200});
    return {reference,proof:{reference,amount:50000,currency:'NGN',domain:'test',recipient:{recipient_code:'RCP_fixture'},transfer_code:'TRF_fixture',status:'success'}};
  }
  const withdrawalWallet = async () => (await pool.query('select balance_usd_cents available,locked_usd_cents locked from billing_wallets')).rows[0];
  test('concurrent transfer success consumes one reserve and reversal refunds once without another reserve',async()=>{
    const {reference,proof}=await withdrawalFixture();
    await Promise.all(Array.from({length:5},()=>withdrawalLedger().complete(reference,proof)));
    expect(await withdrawalWallet()).toEqual({available:100,locked:700});
    await Promise.all(Array.from({length:5},()=>withdrawalLedger().complete(reference,{...proof,status:'reversed'})));
    expect(await withdrawalWallet()).toEqual({available:600,locked:700});
    expect((await pool.query('select status from billing_transactions')).rows[0].status).toBe('reversed');
  });
  test('transfer failure/reversal overlap releases reserved principal only once',async()=>{
    const {reference,proof}=await withdrawalFixture();
    await Promise.allSettled(['failed','reversed','failed','reversed'].map(status=>withdrawalLedger().complete(reference,{...proof,status})));
    expect(await withdrawalWallet()).toEqual({available:600,locked:700});
    await expect(withdrawalLedger().complete(reference,proof)).rejects.toThrow();
    expect(await withdrawalWallet()).toEqual({available:600,locked:700});
  });
  test('mismatched provider recipient cannot move a reserved withdrawal',async()=>{
    const {reference,proof}=await withdrawalFixture();
    await expect(withdrawalLedger().complete(reference,{...proof,recipient:{recipient_code:'RCP_foreign'}})).rejects.toThrow();
    expect(await withdrawalWallet()).toEqual({available:100,locked:1200});
    expect((await pool.query('select status from billing_transactions')).rows[0].status).toBe('pending');
  });
  test('withdrawal receipt failure rolls back wallet and request before an explicit completion retry',async()=>{
    const {reference,proof}=await withdrawalFixture();
    await pool.query("create function reject_withdrawal_receipt() returns trigger language plpgsql as $$ begin if new.type='wallet_withdraw' and new.status='completed' then raise exception 'injected receipt failure'; end if; return new; end $$");
    await pool.query('create trigger reject_withdrawal_receipt before update on billing_transactions for each row execute function reject_withdrawal_receipt()');
    try {
      await expect(withdrawalLedger().complete(reference,proof)).rejects.toThrow();
      expect(await withdrawalWallet()).toEqual({available:100,locked:1200});
      expect((await pool.query('select status from billing_withdrawal_requests')).rows[0].status).toBe('processing');
    } finally {await pool.query('drop trigger reject_withdrawal_receipt on billing_transactions');await pool.query('drop function reject_withdrawal_receipt()');}
    await withdrawalLedger().complete(reference,proof);expect(await withdrawalWallet()).toEqual({available:100,locked:700});
  });

  /** Asks as an owner does: confirms the quote and then sets the money aside. */
  async function reserveNow(request:string,bank:string,cents=500) {const quote=await withdrawalLedger().quote(owner,request,bank,cents);return withdrawalLedger().reserve(owner,request,bank,cents,quote.quoteId);}
  const requests = "type='wallet_withdraw'";
  async function reservableWithdrawal(balance=1500) {
    const [bank] = await db.insert(schema.billingBankAccounts).values({userId:owner,bankName:'Fixture',bankCode:'000',accountNumber:'0000000000',accountName:'Synthetic',isVerified:true,recipientCode:'RCP_fixture'}).returning();
    await sellAt100();
    await db.insert(schema.billingWallets).values({userId:owner,balanceUsdCents:balance});
    await earned(balance);
    return bank.id;
  }
  /** The only way a real request is made: from a quote its owner confirmed. */
  async function confirmedWithdrawal() {
    const bank=await reservableWithdrawal(),request=randomUUID(),quote=await withdrawalLedger().quote(owner,request,bank,500);
    return {quote,reserved:await withdrawalLedger().reserve(owner,request,bank,500,quote.quoteId,'1'.repeat(64))};
  }
  test('concurrent quotes are durable, reserve no funds and bind exact net payout on confirmation', async () => {
    const bank = await reservableWithdrawal(), request = randomUUID();
    const quotes = await Promise.all(Array.from({ length: 4 }, () => withdrawalLedger().quote(owner, request, bank, 500)));
    expect(new Set(quotes.map(q => q.quoteId)).size).toBe(1);
    const q = quotes[0];
    expect(q).toMatchObject({ grossKobo: 50000, netKobo: 49000, transferFeeKobo: 1000, stampDutyKobo: 0 });
    expect(await withdrawalWallet()).toEqual({ available: 1500, locked: 0 });
    await Promise.all(Array.from({ length: 4 }, () => withdrawalLedger().reserve(owner, request, bank, 500, q.quoteId)));
    expect(await withdrawalWallet()).toEqual({ available: 1000, locked: 500 });
    const rows = (await pool.query('select amount_ngn_kobo,metadata from billing_transactions where '+requests)).rows;
    expect(rows).toHaveLength(1); expect(rows[0].amount_ngn_kobo).toBe(49000);
    expect(JSON.parse(rows[0].metadata).payoutQuote.quoteId).toBe(q.quoteId);
  });
  test.each(['failed','reversed','rejected','blocked','abandoned'])('a transfer Paystack confirms as %s returns the full amount exactly once', async outcome => {
    const bank = await reservableWithdrawal(), request = randomUUID(), ledger = withdrawalLedger();
    const q = await ledger.quote(owner, request, bank, 500);
    const reserved = await ledger.reserve(owner, request, bank, 500, q.quoteId);
    const proof = {reference:reserved.reference,amount:q.netKobo,currency:'NGN',domain:'test',recipient:{recipient_code:'RCP_fixture'},transfer_code:'TRF_quoted',status:outcome};
    await ledger.dispatchIntent(owner,reserved.reference,true);
    if (outcome === 'reversed') await ledger.complete(reserved.reference,{...proof,status:'success'});
    const before = await withdrawalWallet();
    for (const wrong of [{amount:q.netKobo+1},{domain:'live'},{reference:'wd_'+'0'.repeat(40)},{recipient:{recipient_code:'RCP_other'}}]) await expect(ledger.complete(reserved.reference,{...proof,...wrong})).rejects.toThrow();
    expect(await withdrawalWallet()).toEqual(before);
    await Promise.all(Array.from({length:4},()=>ledger.complete(reserved.reference,proof)));
    expect(await withdrawalWallet()).toEqual({available:1500,locked:0});
    const receipt=(await pool.query('select metadata from billing_transactions where '+requests)).rows[0];
    expect(JSON.parse(receipt.metadata).refundReconciliation).toMatchObject({retainedKobo:0,retainedUsdCents:0,refundUsdCents:500});
  });

  test('wrong quote confirmation and changed details cannot reserve funds', async () => {
    const bank = await reservableWithdrawal(), request = randomUUID();
    const q = await withdrawalLedger().quote(owner, request, bank, 500);
    await expect(withdrawalLedger().reserve(owner, request, bank, 500, randomUUID())).rejects.toThrow();
    await expect(withdrawalLedger().reserve(owner, request, bank, 600, q.quoteId)).rejects.toThrow();
    await expect(withdrawalLedger().quote(owner, request, bank, 600)).rejects.toThrow();
    expect(await withdrawalWallet()).toEqual({ available: 1500, locked: 0 });
  });
  test('recipient changes invalidate reviewed quotes without touching wallet balances', async () => {
    const bank = await reservableWithdrawal(), request = randomUUID();
    const q = await withdrawalLedger().quote(owner, request, bank, 500);
    await pool.query('update billing_bank_accounts set recipient_code=$1 where id=$2', ['RCP_changed', bank]);
    await expect(withdrawalLedger().reserve(owner, request, bank, 500, q.quoteId)).rejects.toThrow('Recipient changed');
    expect(await withdrawalWallet()).toEqual({ available: 1500, locked: 0 });
  });

  test('expired quote requires a new review and cannot reserve money', async () => {
    const bank = await reservableWithdrawal(), request = randomUUID();
    const q = await withdrawalLedger().quote(owner, request, bank, 500);
    await pool.query('update billing_provider_events set raw_payload=$1', [JSON.stringify({ ...q, expiresAt: new Date(0).toISOString() })]);
    await expect(withdrawalLedger().reserve(owner, request, bank, 500, q.quoteId)).rejects.toThrow();
    expect(await withdrawalWallet()).toEqual({ available: 1500, locked: 0 });
  });

  test('concurrent duplicate withdrawal requests reserve once and bind immutable details',async()=>{
    const bank=await reservableWithdrawal(),request=randomUUID();
    const quote=await withdrawalLedger().quote(owner,request,bank,500);
    const results=await Promise.all(Array.from({length:5},()=>withdrawalLedger().reserve(owner,request,bank,500,quote.quoteId)));
    expect(new Set(results.map(result=>result.withdrawalId)).size).toBe(1);
    expect(await withdrawalWallet()).toEqual({available:1000,locked:500});
    expect((await pool.query('select count(*)::int n from billing_transactions where '+requests)).rows[0].n).toBe(1);
    await expect(withdrawalLedger().reserve(owner,request,bank,600,quote.quoteId)).rejects.toThrow();
    expect(await withdrawalWallet()).toEqual({available:1000,locked:500});
  });
  test('competing withdrawals cannot overdraw one wallet',async()=>{
    const bank=await reservableWithdrawal(700);
    const results=await Promise.allSettled([reserveNow(randomUUID(),bank),reserveNow(randomUUID(),bank)]);
    expect(results.filter(result=>result.status==='fulfilled')).toHaveLength(1);
    expect(await withdrawalWallet()).toEqual({available:200,locked:500});
  });
  test('stale FX or foreign bank cannot reserve funds',async()=>{
    const bank=await reservableWithdrawal();
    await expect(reserveNow(randomUUID(),randomUUID())).rejects.toThrow();
    await pool.query("update billing_exchange_rates set provider_updated_at=now()-interval '25 hours'");
    await expect(reserveNow(randomUUID(),bank)).rejects.toThrow();
    expect(await withdrawalWallet()).toEqual({available:1500,locked:0});
    expect((await pool.query('select count(*)::int n from billing_transactions where '+requests)).rows[0].n).toBe(0);
  });

  test('suspended account cannot create a withdrawal reservation',async()=>{
    const bank=await reservableWithdrawal();await pool.query("update users set status='SUSPENDED' where id=$1",[owner]);
    await expect(reserveNow(randomUUID(),bank)).rejects.toThrow();
    expect(await withdrawalWallet()).toEqual({available:1500,locked:0});
  });

  test('concurrent withdrawal dispatch calls provider once and recovery never sends another payout',async()=>{
    const {reserved,quote}=await confirmedWithdrawal();
    const proof={reference:reserved.reference,amount:quote.netKobo,currency:'NGN',domain:'test',recipient:{recipient_code:'RCP_fixture'},transfer_code:'TRF_fixture',status:'pending'};
    const provider:any={verifyTransfer:jest.fn(async()=>({...proof,status:'success'}))};
    const authority:any={assertReleased:jest.fn(),execute:jest.fn(async()=>({state:'submitted'}))};
    const dispatcher=()=>new WithdrawalDispatchService(withdrawalLedger(),provider,authority);
    await Promise.all(Array.from({length:5},()=>dispatcher().dispatch(owner,reserved.reference)));
    expect(authority.execute).toHaveBeenCalledTimes(1);expect(await withdrawalWallet()).toEqual({available:1000,locked:500});
    const result=await dispatcher().recover(owner,reserved.reference);expect(result.status).toBe('completed');
    expect(authority.execute).toHaveBeenCalledTimes(1);expect(provider.verifyTransfer).toHaveBeenCalledTimes(1);
    expect(await withdrawalWallet()).toEqual({available:1000,locked:0});
  });
  test('lost transfer initialization acknowledgement stays reserved across new instances without replay',async()=>{
    const {reserved}=await confirmedWithdrawal();
    const provider:any={verifyTransfer:jest.fn(async()=>{throw Error('not found is not absence proof');})};
    const authority:any={assertReleased:jest.fn(),execute:jest.fn(async()=>{throw Error('lost acknowledgement');}),release:jest.fn(async()=>({released:false,state:'unknown'}))};
    const dispatcher=()=>new WithdrawalDispatchService(withdrawalLedger(),provider,authority);
    await dispatcher().dispatch(owner,reserved.reference);
    await dispatcher().dispatch(owner,reserved.reference);
    await dispatcher().recover(owner,reserved.reference);
    expect(authority.execute).toHaveBeenCalledTimes(1);expect(await withdrawalWallet()).toEqual({available:1000,locked:500});
    await expect(dispatcher().recover(randomUUID(),reserved.reference)).rejects.toThrow();
    expect(provider.verifyTransfer).toHaveBeenCalledTimes(1);
  });
  test('callback before dispatch acknowledgement cannot be overwritten with pending',async()=>{
    const {reserved,quote}=await confirmedWithdrawal();
    const proof={reference:reserved.reference,amount:quote.netKobo,currency:'NGN',domain:'test',recipient:{recipient_code:'RCP_fixture'},transfer_code:'TRF_fixture',status:'success'};
    const authority:any={assertReleased:jest.fn(),execute:jest.fn(async()=>{await withdrawalLedger().complete(reserved.reference,proof);return {state:'submitted'};})};
    await new WithdrawalDispatchService(withdrawalLedger(),{} as any,authority).dispatch(owner,reserved.reference);
    expect((await withdrawalLedger().dispatchIntent(owner,reserved.reference,false)).status).toBe('completed');expect(await withdrawalWallet()).toEqual({available:1000,locked:0});
  });

  test('duplicate cancellation refunds only an undispatched owned withdrawal once',async()=>{
    const bank=await reservableWithdrawal(),reserved=await reserveNow(randomUUID(),bank);
    await expect(withdrawalLedger().cancel(randomUUID(),reserved.reference)).rejects.toThrow();
    await Promise.all(Array.from({length:5},()=>withdrawalLedger().cancel(owner,reserved.reference)));
    expect(await withdrawalWallet()).toEqual({available:1500,locked:0});
    const claim=await withdrawalLedger().dispatchIntent(owner,reserved.reference,true);expect(claim.claimed).toBe(false);
    expect(claim.status).toBe('cancelled');
  });
  test('cancellation and dispatch ownership race cannot both refund and send',async()=>{
    const bank=await reservableWithdrawal(),reserved=await reserveNow(randomUUID(),bank);
    const results=await Promise.allSettled([withdrawalLedger().cancel(owner,reserved.reference),withdrawalLedger().dispatchIntent(owner,reserved.reference,true)]);
    const dispatch=results[1];expect(dispatch.status).toBe('fulfilled');
    if(dispatch.status==='fulfilled' && dispatch.value.claimed){
      expect(results[0].status).toBe('rejected');expect(await withdrawalWallet()).toEqual({available:1000,locked:500});
      await expect(withdrawalLedger().cancel(owner,reserved.reference)).rejects.toThrow();
    }else{expect(results[0].status).toBe('fulfilled');expect(await withdrawalWallet()).toEqual({available:1500,locked:0});}
  });

  const withdrawalHooks=()=>new WebhooksService(db,{verifyWebhookSignature:()=>true} as any,{} as any,withdrawalLedger());
  test('PLAN0150 rejected transfer replay preserves the successful acknowledgement', async () => {
    const { proof } = await withdrawalFixture();
    const hooks = withdrawalHooks();
    const webhook = (data: unknown) => hooks.handlePaystackWebhook(
      JSON.stringify({ event: 'transfer.success', data }), 'synthetic',
    );
    await expect(webhook(proof)).resolves.toEqual({ status: 'success' });
    await expect(webhook({ ...proof, amount: proof.amount + 1 })).rejects.toThrow('requires retry/reconciliation');
    expect((await pool.query('select processed, error_message from billing_provider_events')).rows)
      .toEqual([{ processed: true, error_message: null }]);
    expect(await withdrawalWallet()).toEqual({ available: 100, locked: 700 });
  });

  test('duplicate transfer callbacks use one ledger effect and separate event-type receipts',async()=>{
    const {reference,proof}=await withdrawalFixture();
    await Promise.all(Array.from({length:4},()=>withdrawalHooks().handlePaystackWebhook(JSON.stringify({event:'transfer.success',data:proof}),'synthetic')));
    expect(await withdrawalWallet()).toEqual({available:100,locked:700});
    await withdrawalHooks().handlePaystackWebhook(JSON.stringify({event:'transfer.reversed',data:{...proof,status:'reversed'}}),'synthetic');
    expect(await withdrawalWallet()).toEqual({available:600,locked:700});
    const events=(await pool.query('select event_type,processed from billing_provider_events order by event_type')).rows;
    expect(events).toHaveLength(2);expect(events.every((event:any)=>event.processed)).toBe(true);
  });
  test('transfer callback acknowledgement failure does not undo or repeat a committed receipt',async()=>{
    const {proof}=await withdrawalFixture();const body=JSON.stringify({event:'transfer.success',data:proof});
    await pool.query("create function reject_transfer_ack() returns trigger language plpgsql as $$ begin if new.processed then raise exception 'injected ack failure'; end if; return new; end $$");
    await pool.query('create trigger reject_transfer_ack before update on billing_provider_events for each row execute function reject_transfer_ack()');
    try {
      await expect(withdrawalHooks().handlePaystackWebhook(body,'synthetic')).rejects.toThrow();
      expect(await withdrawalWallet()).toEqual({available:100,locked:700});
      expect((await pool.query('select processed from billing_provider_events')).rows[0].processed).toBe(false);
    }finally{await pool.query('drop trigger reject_transfer_ack on billing_provider_events');await pool.query('drop function reject_transfer_ack()');}
    await withdrawalHooks().handlePaystackWebhook(body,'synthetic');expect(await withdrawalWallet()).toEqual({available:100,locked:700});
    expect((await pool.query('select processed from billing_provider_events')).rows[0].processed).toBe(true);
  });

  test('recipient verification revoked after reservation cannot acquire dispatch ownership',async()=>{
    const bank=await reservableWithdrawal(),reserved=await reserveNow(randomUUID(),bank);
    await pool.query('update billing_bank_accounts set is_verified=false where id=$1',[bank]);
    await expect(withdrawalLedger().dispatchIntent(owner,reserved.reference,true)).rejects.toThrow();
    expect((await withdrawalLedger().dispatchIntent(owner,reserved.reference,false)).dispatchStarted).toBe(false);
    await withdrawalLedger().cancel(owner,reserved.reference);expect(await withdrawalWallet()).toEqual({available:1500,locked:0});
  });

  test('PLAN0150 rejected funding replay cannot overwrite a processed webhook receipt', async () => {
    const row = await intent();
    const psp = { paymentDomain: () => 'test', verifyWebhookSignature: () => true } as any;
    const hooks = new WebhooksService(db, psp, service(psp));
    const webhook = (data: unknown) => hooks.handlePaystackWebhook(
      JSON.stringify({ event: 'charge.success', data }), 'synthetic',
    );
    const valid = proof(row);
    const changed = { ...valid, amount: valid.amount + 1 };
    await expect(webhook(changed)).rejects.toThrow('does not match');
    expect((await pool.query('select processed, error_message from billing_provider_events')).rows)
      .toEqual([{ processed: false, error_message: 'Funding confirmation requires retry/reconciliation' }]);
    expect((await pool.query('select balance_usd_cents from billing_wallets')).rows).toEqual([]);

    await expect(webhook(valid)).resolves.toEqual({ status: 'success' });
    await expect(webhook(changed)).rejects.toThrow('does not match');
    expect((await pool.query('select processed, error_message from billing_provider_events')).rows)
      .toEqual([{ processed: true, error_message: null }]);
    expect((await pool.query('select balance_usd_cents, version from billing_wallets')).rows)
      .toEqual([{ balance_usd_cents: 500, version: 1 }]);
  });

  test.each(['callback-first','webhook-first','concurrent'])('verified funding callback and webhook credit once: %s',async order=>{
    const row=await intent();
    const psp:any={paymentDomain:()=> 'test',verifyTransaction:jest.fn(async()=>proof(row)),verifyWebhookSignature:()=>true};
    const wallet=service(psp),hooks=new WebhooksService(db,psp,wallet);
    const callback=()=>wallet.verifyFunding(row.reference,owner);
    const webhook=()=>hooks.handlePaystackWebhook(JSON.stringify({event:'charge.success',data:proof(row)}),'synthetic');
    if(order==='callback-first'){await callback();await webhook();}
    else if(order==='webhook-first'){await webhook();await callback();expect(psp.verifyTransaction).not.toHaveBeenCalled();}
    else await Promise.all([callback(),webhook()]);
    await callback();await webhook();
    const balance=(await pool.query('select balance_usd_cents,version from billing_wallets')).rows[0];
    expect(balance).toEqual({balance_usd_cents:500,version:1});
    const receipt=(await pool.query('select idempotency_key,status from billing_transactions')).rows[0];
    expect(receipt).toEqual({idempotency_key:'wallet-fund:v2:'+row.id,status:'completed'});
    expect((await pool.query('select count(*)::int n from billing_provider_events where processed')).rows[0].n).toBe(1);
  });

  test('PLAN0104 house CFIG preview and deterministic cohort replay under original caps', async () => {
    const prevSecret = process.env.ADS_EVIDENCE_HASH_SECRET;
    const prevKeyId = process.env.ADS_EVIDENCE_HASH_KEY_ID;
    process.env.ADS_EVIDENCE_HASH_SECRET = 'plan0104-house-evidence-signing-secret-32b';
    process.env.ADS_EVIDENCE_HASH_KEY_ID = 'evidence-v1';
    const day = '2026-01-10';
    const month = '2026-01';
    await pool.query(`
      create function reject_cfig_history_mutation() returns trigger language plpgsql as $$
      begin raise exception 'cfig ledger is append-only'; end; $$;
      create table cfig_policies (
        id uuid primary key, request_id uuid not null unique, fingerprint text not null,
        terms jsonb not null, created_by uuid not null references users(id),
        approved_by uuid references users(id), approval_request_id uuid unique, approval_reason text,
        created_at timestamptz not null default now(), approved_at timestamptz
      );
      create table cfig_period_budgets (
        month text primary key, policy_id uuid not null references cfig_policies(id),
        snapshot jsonb not null, snapshot_hash text not null, created_at timestamptz not null default now()
      );
      create table cfig_finalizations (
        day date primary key, request_id uuid not null unique, fingerprint text not null,
        actor_id uuid not null references users(id), reason text not null,
        snapshot jsonb not null, snapshot_hash text not null, created_at timestamptz not null default now()
      );
      create table cfig_event_reviews (
        id uuid primary key, event_id uuid not null references ads_interactions(id),
        request_id uuid not null unique, fingerprint text not null,
        outcome text not null check (outcome in ('eligible', 'invalid')),
        actor_id uuid not null references users(id), reason text not null,
        payload jsonb not null, key_id text not null, record_hash text not null,
        created_at timestamptz not null
      );
      create trigger cfig_reviews_immutable before update or delete on cfig_event_reviews
        for each row execute function reject_cfig_history_mutation();
      create table cfig_allocations (
        event_id uuid primary key references ads_interactions(id),
        day date not null references cfig_finalizations(day),
        serve_id uuid not null references ads_serves(id),
        promoter_id uuid not null references ads_promoters(id),
        policy_id uuid references cfig_policies(id),
        metric text not null, outcome text not null,
        entitled bigint not null check (entitled >= 0),
        allocated bigint not null check (allocated >= 0 and allocated <= entitled),
        badge_eligible boolean not null, source_key text not null unique,
        review_id uuid references cfig_event_reviews(id),
        source_snapshot jsonb not null, created_at timestamptz not null default now()
      );
      create table cfig_ledger (
        id uuid primary key default gen_random_uuid(),
        request_id uuid not null unique, fingerprint text not null,
        event_id uuid not null references ads_interactions(id),
        promoter_id uuid not null references ads_promoters(id),
        policy_id uuid not null references cfig_policies(id),
        kind text not null,
        pending_delta bigint not null, available_delta bigint not null,
        converted_delta bigint not null default 0, invalid_delta bigint not null,
        actor_id uuid not null references users(id),
        reason text not null check (length(reason) between 3 and 500),
        created_at timestamptz not null default now(),
        constraint cfig_ledger_moves check (
          (kind = 'accrue' and pending_delta > 0 and available_delta = 0 and invalid_delta = 0 and converted_delta = 0) or
          (kind = 'clear' and pending_delta < 0 and available_delta = -pending_delta and invalid_delta = 0 and converted_delta = 0) or
          (kind = 'invalidate' and pending_delta <= 0 and available_delta <= 0 and invalid_delta > 0 and invalid_delta = -(pending_delta + available_delta) and converted_delta = 0) or
          (kind = 'convert' and pending_delta = 0 and available_delta < 0 and invalid_delta = 0 and converted_delta = -available_delta) or
          (kind = 'restore' and converted_delta = 0 and (
            (pending_delta >= 0 and available_delta >= 0 and (pending_delta + available_delta) > 0 and invalid_delta <= 0 and (invalid_delta = 0 or invalid_delta = -(pending_delta + available_delta))) or
            (pending_delta <= 0 and available_delta <= 0 and (pending_delta + available_delta) < 0 and invalid_delta = 0)
          ))
        )
      );
      create unique index cfig_ledger_event_kind_uq on cfig_ledger (event_id, kind) where kind in ('accrue', 'clear');
      create trigger cfig_ledger_immutable before update or delete on cfig_ledger
        for each row execute function reject_cfig_history_mutation();
    `);
    try {
      const reviewer = randomUUID();
      const publisher = randomUUID();
      await pool.query("insert into users(id,email,status) values ($1,'reviewer@example.test','ACTIVE'),($2,'housepub@example.test','ACTIVE')", [reviewer, publisher]);
      const [campaign] = await db.insert(schema.adsCampaigns).values({ advertiserId: owner, title: 'House Campaign', budgetUsdCents: 0, remainingBudgetUsdCents: 0 }).returning();
      const [promoter] = await db.insert(schema.adsPromoters).values({ userId: publisher, type: 'INDIVIDUAL' }).returning();
      const [stack] = await db.insert(schema.adsCreativeStacks).values({ campaignId: campaign.id, name: 'House Stack', position: 1 }).returning();
      const [creative] = await db.insert(schema.adsCreatives).values({ campaignId: campaign.id, adStackId: stack.id, headline: 'House', destinationUrl: 'https://example.test', status: 'active', reviewStatus: 'approved' }).returning();
      const [placement] = await db.insert(schema.adsPlacements).values({ campaignId: campaign.id, creativeId: creative.id, promoterId: promoter.id, placementToken: randomUUID() }).returning();

      const servedA = new Date('2026-01-10T01:00:00.000Z');
      const servedB = new Date('2026-01-10T02:00:00.000Z');
      const [serveA] = await db.insert(schema.adsServes).values({
        campaignId: campaign.id, creativeId: creative.id, promoterId: promoter.id, placementId: placement.id,
        slotHandle: 'house-a', inventoryClass: 'house', deliveryMode: 'normal', servedAt: servedA,
      }).returning();
      const [serveB] = await db.insert(schema.adsServes).values({
        campaignId: campaign.id, creativeId: creative.id, promoterId: promoter.id, placementId: placement.id,
        slotHandle: 'house-b', inventoryClass: 'house', deliveryMode: 'normal', servedAt: servedB,
      }).returning();
      const [eventA] = await db.insert(schema.adsInteractions).values({
        placementId: placement.id, promoterId: promoter.id, serveId: serveA.id, type: 'click',
        verificationVersion: 2, isValid: true, createdAt: servedA,
      }).returning();
      const [eventB] = await db.insert(schema.adsInteractions).values({
        placementId: placement.id, promoterId: promoter.id, serveId: serveB.id, type: 'click',
        verificationVersion: 2, isValid: true, createdAt: servedB,
      }).returning();

      const policyId = randomUUID();
      // Daily cap = 1.0 CFIG (1_000_000 micro-CFIG); 10 clicks per CFIG => 100_000n? We want 600_000n per click => clicksPerCfig = 1? Wait: policy requires integer >= 1.
      // With clicksPerCfig = 1 (1 CFIG = 1_000_000n per click) and dailyCapApprovedCfig = 1 -> daily cap = 1_000_000n:
      // Actually dailyCap = 1.5 CFIG or dailyCap = 1 CFIG (so Click A = 1_000_000n, Click B = 0n initially, OR views/clicks: view = 100_000n, click = 600_000n? Let's check units: clicksPerCfig = 2 => 500_000n per click, dailyCap = 1 CFIG => Click A = 500_000n, Click B = 500_000n; OR clicksPerCfig = 1 => 1_000_000n/click, dailyCapApprovedCfig = 1 => A = 1_000_000n, B = 0n (DAILY_CAP)!).
      const canonicalHouse = require('../../../api/ads-api/src/modules/cfig/cfig-allocation').canonicalHousePolicy();
      const customHouse = {
        ...canonicalHouse,
        enabled: true,
        impressionsPerCfig: 10,
        clicksPerCfig: 1,
        dailyCapApprovedCfig: 1,
        monthlyCapPerPromoterCfig: 10,
        monthlyBudgetUsdCents: 10000,
        maxOutstandingUsdCents: 10000,
        maxCandidatesPerDay: 5000,
      };
      const houseTerms = {
        version: customHouse.policyVersion,
        termsVersion: customHouse.policyVersion,
        effectiveFrom: '2026-01-01T00:00:00.000Z',
        houseRewards: customHouse,
      };
      await pool.query(
        'insert into cfig_policies(id,request_id,fingerprint,terms,created_by,approved_by,approval_request_id,approval_reason,approved_at) values ($1,$2,$3,$4,$5,$6,$7,$8,now())',
        [policyId, randomUUID(), 'pol-fp', houseTerms, owner, reviewer, randomUUID(), 'Approved house test policy'],
      );
      await pool.query(
        'insert into cfig_period_budgets(month,policy_id,snapshot,snapshot_hash) values ($1,$2,$3,$4)',
        [month, policyId, houseTerms.houseRewards, 'budget-hash'],
      );
      const finAt = new Date('2026-01-11T01:00:00.000Z');
      await pool.query(
        'insert into cfig_finalizations(day,request_id,fingerprint,actor_id,reason,snapshot,snapshot_hash,created_at) values ($1,$2,$3,$4,$5,$6,$7,$8)',
        [day, randomUUID(), 'fin-fp', owner, 'Finalize test day', { policyId, policy: houseTerms }, 'fin-hash', finAt],
      );

      const signReview = (id: string, evId: string, outcome: 'eligible' | 'invalid', at: Date) => {
        const payload = { id, eventId: evId, outcome, actorId: reviewer, createdAt: at.toISOString(), reason: 'test review' };
        return { payload, hash: evidenceSignature({ ...payload, keyId: 'evidence-v1' }) };
      };

      const revAId = randomUUID();
      const revBId = randomUUID();
      const revA = signReview(revAId, eventA.id, 'eligible', servedA);
      const revB = signReview(revBId, eventB.id, 'eligible', servedB);
      await pool.query(
        'insert into cfig_event_reviews(id,event_id,request_id,fingerprint,outcome,actor_id,reason,payload,key_id,record_hash,created_at) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11),($12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)',
        [
          revAId, eventA.id, randomUUID(), 'fp-ra', 'eligible', reviewer, 'initial', revA.payload, 'evidence-v1', revA.hash, servedA,
          revBId, eventB.id, randomUUID(), 'fp-rb', 'eligible', reviewer, 'initial', revB.payload, 'evidence-v1', revB.hash, servedB,
        ],
      );

      const snapA = { eventId: eventA.id, serveId: serveA.id, promoterId: promoter.id, servedAt: servedA.toISOString(), receivedAt: servedA.toISOString(), validatedAt: servedA.toISOString(), metric: 'click', eligible: true, policyId };
      const snapB = { eventId: eventB.id, serveId: serveB.id, promoterId: promoter.id, servedAt: servedB.toISOString(), receivedAt: servedB.toISOString(), validatedAt: servedB.toISOString(), metric: 'click', eligible: true, policyId, exclusion: undefined };
      await pool.query(
        `insert into cfig_allocations(event_id,day,serve_id,promoter_id,policy_id,metric,outcome,entitled,allocated,badge_eligible,source_key,review_id,source_snapshot,created_at)
         values ($1,$2,$3,$4,$5,'click','ALLOCATED',1000000,1000000,true,$6,$7,$8,$9)`,
        [eventA.id, day, serveA.id, promoter.id, policyId, `event:${eventA.id}`, revAId, snapA, finAt],
      );
      await pool.query(
        `insert into cfig_allocations(event_id,day,serve_id,promoter_id,policy_id,metric,outcome,entitled,allocated,badge_eligible,source_key,review_id,source_snapshot,created_at)
         values ($1,$2,$3,$4,$5,'click','DAILY_CAP',1000000,0,true,$6,$7,$8,$9)`,
        [eventB.id, day, serveB.id, promoter.id, policyId, `event:${eventB.id}`, revBId, snapB, finAt],
      );

      await pool.query(
        `insert into cfig_ledger(id,request_id,fingerprint,event_id,promoter_id,policy_id,kind,pending_delta,available_delta,converted_delta,invalid_delta,actor_id,reason,created_at)
         values ($1,$2,'fp-l1',$3,$4,$5,'accrue',1000000,0,0,0,$6,'Initial accrual',$7)`,
        [randomUUID(), randomUUID(), eventA.id, promoter.id, policyId, owner, finAt],
      );

      // 1. Negative case first: forged signature fails closed with zero ledger writes.
      const forgedAt = new Date('2026-01-12T01:00:00.000Z');
      const forgedRevId = randomUUID();
      await pool.query(
        'insert into cfig_event_reviews(id,event_id,request_id,fingerprint,outcome,actor_id,reason,payload,key_id,record_hash,created_at) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
        [forgedRevId, eventA.id, randomUUID(), 'fp-forged', 'invalid', reviewer, 'forged', { id: forgedRevId, eventId: eventA.id, outcome: 'invalid' }, 'evidence-v1', 'f'.repeat(64), forgedAt],
      );
      const previewWindow = { lower: '2026-01-01T00:00:00.000Z', upper: '2026-02-01T00:00:00.000Z' };
      expect(await houseCfigCorrectionPreview(db, previewWindow)).toEqual([]);
      await expect(reconcileHouseCfigCorrections(db, previewWindow)).rejects.toThrow(/Invalid CFIG review evidence signature/);
      expect((await pool.query('select count(*)::int as c from cfig_ledger')).rows[0].c).toBe(1);

      // 2. Valid signed invalidation for Click A -> preview detects, replay invalidates A and allocates freed cap to Click B!
      const invAt = new Date('2026-01-12T02:00:00.000Z');
      const invRevId = randomUUID();
      const invRev = signReview(invRevId, eventA.id, 'invalid', invAt);
      await pool.query(
        'insert into cfig_event_reviews(id,event_id,request_id,fingerprint,outcome,actor_id,reason,payload,key_id,record_hash,created_at) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
        [invRevId, eventA.id, randomUUID(), 'fp-inv', 'invalid', reviewer, 'post_click_fraud', invRev.payload, 'evidence-v1', invRev.hash, invAt],
      );
      const beforePreview = await houseCfigCorrectionPreview(db, previewWindow);
      expect(beforePreview).toEqual([{ eventId: eventA.id, pendingMicroCfig: '1000000', availableMicroCfig: '0', convertedMicroCfig: '0' }]);

      const rec1 = await reconcileHouseCfigCorrections(db, previewWindow);
      expect(rec1.invalidatedEvents).toBe(1);
      expect(rec1.invalidatedMicroCfig).toBe('1000000');
      expect(rec1.restoredEvents).toBe(1);
      expect(rec1.restoredMicroCfig).toBe('1000000');
      expect(await houseCfigCorrectionPreview(db, previewWindow)).toEqual([]);

      const balAfterInv = await pool.query(
        'select event_id, coalesce(sum(pending_delta),0)::text as pending, coalesce(sum(invalid_delta),0)::text as invalid from cfig_ledger group by event_id order by event_id',
      );
      const mapAfterInv = new Map(balAfterInv.rows.map((r: any) => [r.event_id, r]));
      expect(mapAfterInv.get(eventA.id)).toEqual({ event_id: eventA.id, pending: '0', invalid: '1000000' });
      expect(mapAfterInv.get(eventB.id)).toEqual({ event_id: eventB.id, pending: '1000000', invalid: '0' });

      // Idempotent repeat run
      const ledgerCountAfterInv = (await pool.query('select count(*)::int as c from cfig_ledger')).rows[0].c;
      const recRepeat = await reconcileHouseCfigCorrections(db, previewWindow);
      expect(recRepeat.invalidatedEvents).toBe(0);
      expect(recRepeat.restoredEvents).toBe(0);
      expect((await pool.query('select count(*)::int as c from cfig_ledger')).rows[0].c).toBe(ledgerCountAfterInv);

      // 3. Overturn Click A back to eligible -> A restored and Click B reclaimed under original 1_000_000n daily cap!
      const ovAt = new Date('2026-01-12T03:00:00.000Z');
      const ovRevId = randomUUID();
      const ovRev = signReview(ovRevId, eventA.id, 'eligible', ovAt);
      await pool.query(
        'insert into cfig_event_reviews(id,event_id,request_id,fingerprint,outcome,actor_id,reason,payload,key_id,record_hash,created_at) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
        [ovRevId, eventA.id, randomUUID(), 'fp-ov', 'eligible', reviewer, 'appeal_overturned', ovRev.payload, 'evidence-v1', ovRev.hash, ovAt],
      );
      const recOverturn = await reconcileHouseCfigCorrections(db, previewWindow);
      expect(recOverturn.restoredEvents).toBe(1);
      expect(recOverturn.restoredMicroCfig).toBe('1000000');
      expect(recOverturn.reclaimedCapMicroCfig).toBe('1000000');

      const balAfterOverturn = await pool.query(
        'select event_id, coalesce(sum(pending_delta),0)::text as pending, coalesce(sum(invalid_delta),0)::text as invalid from cfig_ledger group by event_id',
      );
      const mapAfterOverturn = new Map(balAfterOverturn.rows.map((r: any) => [r.event_id, r]));
      expect(mapAfterOverturn.get(eventA.id)).toEqual({ event_id: eventA.id, pending: '1000000', invalid: '0' });
      expect(mapAfterOverturn.get(eventB.id)).toEqual({ event_id: eventB.id, pending: '0', invalid: '0' });
    } finally {
      if (prevSecret === undefined) delete process.env.ADS_EVIDENCE_HASH_SECRET;
      else process.env.ADS_EVIDENCE_HASH_SECRET = prevSecret;
      if (prevKeyId === undefined) delete process.env.ADS_EVIDENCE_HASH_KEY_ID;
      else process.env.ADS_EVIDENCE_HASH_KEY_ID = prevKeyId;
      await pool.query('drop table if exists cfig_ledger, cfig_allocations, cfig_event_reviews, cfig_finalizations, cfig_period_budgets, cfig_policies cascade');
      await pool.query('drop function if exists reject_cfig_history_mutation() cascade');
    }
  });

  test('PLAN0104 points reversal reconciles cohort entitlement, preserves Rewards Fund backing, records redeemed shortfall, and restores overturned invalidations', async () => {
    const prevSecret = process.env.ADS_EVIDENCE_HASH_SECRET;
    const prevKeyId = process.env.ADS_EVIDENCE_HASH_KEY_ID;
    process.env.ADS_EVIDENCE_HASH_SECRET = 'plan0104-points-evidence-signing-secret-32';
    process.env.ADS_EVIDENCE_HASH_KEY_ID = 'evidence-v1';
    const { version, cpc } = require('../../../shared/src/rewards-performance-policy').canonicalPaidRewardLoops();
    const loopPts = cpc.points; // 10 points per 2 CPC clicks
    await pool.query(`
      create function reject_cfig_history_mutation() returns trigger language plpgsql as $$
      begin raise exception 'history is immutable'; end; $$;
      create type rewards_fund_ledger_type as enum ('sweep_in', 'allocate', 'release', 'spend', 'adjust_in', 'adjust_out');
      create type rewards_point_state as enum ('pending', 'available', 'redemption_reserved', 'redeemed', 'reversed', 'expired');
      create table rewards_fund (
        id uuid primary key default gen_random_uuid(),
        currency varchar(10) not null default 'USD' unique,
        cash_balance_usd_cents bigint not null default 0,
        allocated_usd_cents bigint not null default 0,
        available_usd_cents bigint not null default 0,
        funded_pending_usd_cents bigint not null default 0,
        spent_usd_cents bigint not null default 0,
        version integer not null default 0,
        updated_at timestamptz not null default now(),
        created_at timestamptz not null default now()
      );
      create table rewards_fund_ledger (
        id uuid primary key default gen_random_uuid(),
        fund_id uuid not null references rewards_fund(id),
        type rewards_fund_ledger_type not null,
        amount_cents bigint not null,
        from_bucket varchar(32) not null,
        to_bucket varchar(32) not null,
        cash_balance_after_cents bigint not null,
        available_after_cents bigint not null,
        allocated_after_cents bigint not null,
        funded_pending_after_cents bigint not null,
        source_ref varchar(128) not null,
        description text,
        actor_id uuid references users(id),
        created_at timestamptz not null default now()
      );
      create table rewards_points_balances (
        id uuid primary key default gen_random_uuid(),
        user_id uuid not null unique references users(id) on delete cascade,
        pending_points integer not null default 0,
        available_points integer not null default 0,
        reserved_points integer not null default 0,
        lifetime_earned_points integer not null default 0,
        lifetime_redeemed_points integer not null default 0,
        version integer not null default 0,
        updated_at timestamptz not null default now()
      );
      create table rewards_points_ledger (
        id uuid primary key default gen_random_uuid(),
        lot_id varchar(64) not null,
        user_id uuid not null references users(id) on delete cascade,
        delta_points integer not null,
        state rewards_point_state not null,
        activity_code varchar(64) not null,
        source_ref varchar(128) not null,
        idempotency_key varchar(128) not null unique,
        valuation_microusd bigint not null,
        rate_version integer not null default 1,
        expires_at timestamptz,
        cleared_at timestamptz,
        earned_at timestamptz not null default now(),
        created_at timestamptz not null default now()
      );
      create table reward_program_issues (
        id uuid primary key default gen_random_uuid(),
        request_id uuid not null unique,
        fingerprint text not null,
        user_id uuid not null references users(id),
        kind text not null check (kind in ('paid_loop', 'cfig_conversion', 'legacy_clearance')),
        points integer not null check (points > 0),
        micro_cfig bigint not null default 0,
        source_ref text not null unique,
        payload jsonb not null default '{}'::jsonb,
        created_at timestamptz not null default now()
      );
      create table reward_performance_receipts (
        id uuid primary key default gen_random_uuid(),
        event_id uuid not null unique references ads_interactions(id),
        user_id uuid not null references users(id),
        model text not null check (model in ('cpc', 'cpm')),
        payload jsonb not null,
        created_at timestamptz not null default now()
      );
      create table reward_recovery_cases (
        id uuid primary key,
        request_id uuid not null unique,
        fingerprint text not null,
        issue_id uuid not null references reward_program_issues(id),
        evidence_id uuid not null references ads_event_assessments(id),
        actor_id uuid not null references users(id),
        reason text not null,
        created_at timestamptz not null default now(),
        unique (issue_id, evidence_id)
      );
      create table reward_points_correction_observations (
        id uuid primary key default gen_random_uuid(),
        user_id uuid not null references users(id),
        model text not null check (model in ('cpc', 'cpm')),
        rate_version text not null,
        eligible_events bigint not null,
        issued_points bigint not null,
        entitled_points bigint not null,
        unsupported_points bigint not null,
        created_at timestamptz not null default clock_timestamp()
      );
    `);
    try {
      const f = await settlementFixture();
      const reviewer = randomUUID();
      await pool.query("insert into users(id,email,status) values ($1,'ptsrev@example.test','ACTIVE')", [reviewer]);

      // 200 valid CPC events (2 * cpc.interval) => 2 loops => 20 pts total (10 pending, 10 available), 100c total fund cash (80 avail, 10 alloc, 10 funded_pending).
      const totalClicks = cpc.interval * 2;
      const batchRes = await pool.query(
        `with seq as (select generate_series(1, $1) as idx),
         new_serves as (
           insert into ads_serves(id, campaign_id, creative_id, promoter_id, placement_id, slot_handle, pricing_model, pricing_version, billing_price_nanos)
           select gen_random_uuid(), $2, $3, $4, $5, 'pts-loop-' || idx, 'cpc', 2, 100000000
           from seq
           returning id
         ),
         new_events as (
           insert into ads_interactions(placement_id, promoter_id, serve_id, type, verification_version, is_valid)
           select $5, $4, id, 'click', 2, true from new_serves
           returning id
         )
         insert into reward_performance_receipts(event_id, user_id, model, payload)
         select id, $6, 'cpc', $7::jsonb from new_events
         returning event_id`,
        [totalClicks, f.campaign.id, f.creative.id, f.promoter.id, f.placement.id, f.publisher, JSON.stringify({ rateVersion: version })],
      );
      const evIds: string[] = batchRes.rows.map((r: any) => r.event_id);
      const e1 = { id: evIds[0] };
      const e2 = { id: evIds[cpc.interval - 1] };
      const e3 = { id: evIds[cpc.interval] };
      const e4 = { id: evIds[totalClicks - 1] };

      await pool.query(
        `insert into rewards_fund(currency,cash_balance_usd_cents,available_usd_cents,allocated_usd_cents,funded_pending_usd_cents)
         values ('USD', $1, $2, $3, $4)`,
        [100, 100 - loopPts * 2, loopPts, loopPts],
      );
      await pool.query(
        'insert into rewards_points_balances(user_id,pending_points,available_points,lifetime_earned_points) values ($1,$2,$3,$4)',
        [f.publisher, loopPts, loopPts, loopPts * 2],
      );
      const issue1Id = randomUUID();
      const issue2Id = randomUUID();
      await pool.query(
        `insert into reward_program_issues(id,request_id,fingerprint,user_id,kind,points,source_ref,payload)
         values ($1,$2,'fp-i1',$3,'paid_loop',$4,$5,'{}'::jsonb),
                ($6,$7,'fp-i2',$3,'paid_loop',$4,$8,'{}'::jsonb)`,
        [issue1Id, randomUUID(), f.publisher, loopPts, `paid-loop:${e2.id}`, issue2Id, randomUUID(), `paid-loop:${e4.id}`],
      );

      const signAssessment = async (evId: string, outcome: 'eligible' | 'invalid', supersedesId: string | null, at: Date) => {
        const id = randomUUID();
        const requestId = randomUUID();
        const signed = {
          id,
          eventId: evId,
          campaignId: f.campaign.id,
          requestId,
          actorId: reviewer,
          policyVersion: 'policy-v1',
          outcome,
          reasonCodes: outcome === 'invalid' ? ['post_click_fraud'] : ['overturned'],
          features: { integrity: true },
          supersedesId,
          keyId: 'evidence-v1',
        };
        const recordHash = evidenceSignature(signed);
        await pool.query(
          `insert into ads_event_assessments(id,event_id,campaign_id,request_id,actor_id,policy_version,outcome,reason_codes,features,supersedes_id,record_hash,key_id,created_at)
           values ($1,$2,$3,$4,$5,'policy-v1',$6,$7,$8,$9,$10,'evidence-v1',$11)`,
          [id, evId, f.campaign.id, requestId, reviewer, outcome, JSON.stringify(signed.reasonCodes), JSON.stringify(signed.features), supersedesId, recordHash, at],
        );
        return id;
      };

      const window = { lower: '2020-01-01T00:00:00.000Z', upper: '2099-01-01T00:00:00.000Z' };

      // 1. Negative case first: forged assessment signature rejects with zero mutations.
      await pool.query(
        `insert into ads_event_assessments(id,event_id,campaign_id,request_id,actor_id,policy_version,outcome,reason_codes,features,supersedes_id,record_hash,key_id,created_at)
         values ($1,$2,$3,$4,$5,'policy-v1','invalid','["forged"]'::jsonb,'{}'::jsonb,null,$6,'evidence-v1',$7)`,
        [randomUUID(), e1.id, f.campaign.id, randomUUID(), reviewer, 'e'.repeat(64), new Date('2026-01-05T01:00:00.000Z')],
      );
      await expect(reconcilePaidPointsCorrections(db, window)).rejects.toThrow(/Invalid assessment evidence signature/);
      expect((await pool.query('select pending_points, available_points from rewards_points_balances where user_id=$1', [f.publisher])).rows[0])
        .toEqual({ pending_points: loopPts, available_points: loopPts });

      // 2. Valid signed invalidation for e1 -> 3 valid clicks => entitled = 10 pts => reverses 10 pending pts & releases 10c funded_pending -> available.
      const inv1Id = await signAssessment(e1.id, 'invalid', null, new Date('2026-01-05T02:00:00.000Z'));
      const res1 = await reconcilePaidPointsCorrections(db, window);
      expect(res1.reversedCohorts).toBe(1);
      expect(res1.reversedPoints).toBe(String(loopPts));

      const bal1 = (await pool.query('select pending_points, available_points from rewards_points_balances where user_id=$1', [f.publisher])).rows[0];
      expect(bal1).toEqual({ pending_points: 0, available_points: loopPts });
      const fund1 = (await pool.query("select cash_balance_usd_cents,available_usd_cents,allocated_usd_cents,funded_pending_usd_cents from rewards_fund where currency='USD'")).rows[0];
      expect(Number(fund1.cash_balance_usd_cents)).toBe(100);
      expect(Number(fund1.available_usd_cents)).toBe(100 - loopPts);
      expect(Number(fund1.allocated_usd_cents)).toBe(loopPts);
      expect(Number(fund1.funded_pending_usd_cents)).toBe(0);

      // Preview reflects the net ledger reversal cleanly (0 unsupported) and repeat reconcile is a no-op.
      expect(await paidPointsCorrectionPreview(db, window)).toEqual([
        { promoterUserId: f.publisher, model: 'cpc', eligibleEvents: String(totalClicks - 1), issuedPoints: String(loopPts), entitledPoints: String(loopPts), unsupportedPoints: '0' },
      ]);
      const resRepeat = await reconcilePaidPointsCorrections(db, window);
      expect(resRepeat.reversedCohorts).toBe(0);
      expect(resRepeat.reversedPoints).toBe('0');

      // 3. Promoter redeems 7 of 10 remaining available pts (leaving 3 available, 3 allocated), then 100 more clicks (evIds[100..199]) are invalidated (leaving 99 valid < 100) -> reverses 3, clamps 0, records shortfall=7.
      const redeemed = 7;
      await pool.query('update rewards_points_balances set available_points = available_points - $1, lifetime_redeemed_points = $1 where user_id = $2', [redeemed, f.publisher]);
      await pool.query("update rewards_fund set cash_balance_usd_cents = cash_balance_usd_cents - $1, allocated_usd_cents = allocated_usd_cents - $1, spent_usd_cents = $1 where currency='USD'", [redeemed]);

      const invLoopIds: string[] = [];
      for (let i = 0; i < cpc.interval; i++) {
        const targetEv = evIds[cpc.interval + i];
        invLoopIds.push(await signAssessment(targetEv, 'invalid', null, new Date(Date.parse('2026-01-05T03:00:00.000Z') + i * 1000)));
      }
      const inv3Id = invLoopIds[0];
      const res2 = await reconcilePaidPointsCorrections(db, window);
      expect(res2.reversedPoints).toBe(String(loopPts - redeemed));
      expect(res2.recoveryCasesCreated).toBe(1);
      expect(res2.shortfallPointsRecorded).toBe(String(redeemed));

      const bal2 = (await pool.query('select pending_points, available_points from rewards_points_balances where user_id=$1', [f.publisher])).rows[0];
      expect(bal2).toEqual({ pending_points: 0, available_points: 0 });
      const recCase = (await pool.query('select issue_id, evidence_id, reason from reward_recovery_cases')).rows[0];
      expect(recCase.reason).toContain(`shortfall=${redeemed}`);
      expect([inv1Id, ...invLoopIds]).toContain(recCase.evidence_id);

      // Repeat is idempotent (no second recovery case or negative points)
      const res2Repeat = await reconcilePaidPointsCorrections(db, window);
      expect(res2Repeat.recoveryCasesCreated).toBe(0);
      expect((await pool.query('select count(*)::int as c from reward_recovery_cases')).rows[0].c).toBe(1);

      // 4. Overturn e3 back to eligible (100 valid clicks => entitled = 10, maxCohort = 20 - 7 = 13 => desired 10, currentNet 0 => restores 10 pts using fund available backing).
      await signAssessment(e3.id, 'eligible', inv3Id, new Date('2026-01-05T04:00:00.000Z'));
      const resOverturn = await reconcilePaidPointsCorrections(db, window);
      expect(resOverturn.restoredCohorts).toBe(1);
      expect(resOverturn.restoredPoints).toBe(String(loopPts));

      const bal3 = (await pool.query('select pending_points, available_points from rewards_points_balances where user_id=$1', [f.publisher])).rows[0];
      expect(bal3).toEqual({ pending_points: 0, available_points: loopPts });
      const fund3 = (await pool.query("select cash_balance_usd_cents,available_usd_cents,allocated_usd_cents,funded_pending_usd_cents from rewards_fund where currency='USD'")).rows[0];
      expect(Number(fund3.available_usd_cents) + Number(fund3.allocated_usd_cents) + Number(fund3.funded_pending_usd_cents))
        .toBe(Number(fund3.cash_balance_usd_cents));
      expect(Number(fund3.allocated_usd_cents)).toBe(loopPts);

      // Repeat restore is idempotent (restores only once)
      const resOverturnRepeat = await reconcilePaidPointsCorrections(db, window);
      expect(resOverturnRepeat.restoredCohorts).toBe(0);
      expect(resOverturnRepeat.restoredPoints).toBe('0');
    } finally {
      if (prevSecret === undefined) delete process.env.ADS_EVIDENCE_HASH_SECRET;
      else process.env.ADS_EVIDENCE_HASH_SECRET = prevSecret;
      if (prevKeyId === undefined) delete process.env.ADS_EVIDENCE_HASH_KEY_ID;
      else process.env.ADS_EVIDENCE_HASH_KEY_ID = prevKeyId;
      await pool.query('drop table if exists reward_points_correction_observations, reward_recovery_cases, reward_performance_receipts, reward_program_issues, rewards_points_ledger, rewards_points_balances, rewards_fund_ledger, rewards_fund cascade');
      await pool.query('drop type if exists rewards_point_state, rewards_fund_ledger_type cascade');
      await pool.query('drop function if exists reject_cfig_history_mutation() cascade');
    }
  });

  test('PLAN0104 event-specific cash rebates reverse only the invalidated click, reconcile 55/30/15 split and carries, recover released promoter earnings, and restore overturned events', async () => {
    const prevSecret = process.env.ADS_EVIDENCE_HASH_SECRET;
    const prevKeyId = process.env.ADS_EVIDENCE_HASH_KEY_ID;
    process.env.ADS_EVIDENCE_HASH_SECRET = 'plan0104-cash-evidence-signing-secret-32b';
    process.env.ADS_EVIDENCE_HASH_KEY_ID = 'evidence-v1';
    try {
      const f = await settlementFixture(2_000_000_000n, 'cpc', true); // 200 cents ($2.00) per click -> 55% = 110c publisher
      const preparer = randomUUID();
      const reviewer = randomUUID();
      await pool.query(
        "insert into users(id,email,status) values ($1,'prep104@example.test','ACTIVE'),($2,'rev104@example.test','ACTIVE')",
        [preparer, reviewer],
      );
      const clearance = await clearanceFor([preparer, reviewer]);

      const click1 = await f.add(2);
      const click2 = await f.add(2);
      await f.svc.settle(f.campaign.id, randomUUID(), new Date());
      await pool.query("update ads_promoter_settlement_items set hold_expires_at=now()-interval '1 second'");

      const itemsBefore = (await pool.query("select i.id, (bt.metadata::jsonb)->>'settlementClaimId' as event_id, i.earned_usd_cents, i.billed_usd_cents, i.clearance_status from ads_promoter_settlement_items i join billing_transactions bt on bt.id = i.billing_transaction_id")).rows;
      expect(itemsBefore).toHaveLength(2);
      const item1Id = itemsBefore.find((r: any) => r.event_id === click1.event.id).id;
      const item2Id = itemsBefore.find((r: any) => r.event_id === click2.event.id).id;

      // Clear click1 FIRST so publisher wallet holds 110c of released earnings.
      const prep1 = await clearance.prepare(preparer, item1Id, 'ev-clear-1');
      await clearance.approve(reviewer, item1Id, prep1.draftId);
      const pubWalletAfterClear1 = (await pool.query('select balance_usd_cents from billing_wallets where user_id=$1', [f.publisher])).rows[0].balance_usd_cents;
      expect(pubWalletAfterClear1).toBe(110);

      const signCashAssessment = async (evId: string, outcome: 'eligible' | 'invalid', supersedesId: string | null, at: Date) => {
        const id = randomUUID();
        const requestId = randomUUID();
        const signed = {
          id,
          eventId: evId,
          campaignId: f.campaign.id,
          requestId,
          actorId: reviewer,
          policyVersion: 'policy-v1',
          outcome,
          reasonCodes: outcome === 'invalid' ? ['cpc_redirect_mismatch'] : ['appeal_overturned'],
          features: { integrity: true },
          supersedesId,
          keyId: 'evidence-v1',
        };
        const recordHash = evidenceSignature(signed);
        await pool.query(
          `insert into ads_event_assessments(id,event_id,campaign_id,request_id,actor_id,policy_version,outcome,reason_codes,features,supersedes_id,record_hash,key_id,created_at)
           values ($1,$2,$3,$4,$5,'policy-v1',$6,$7,$8,$9,$10,'evidence-v1',$11)`,
          [id, evId, f.campaign.id, requestId, reviewer, outcome, JSON.stringify(signed.reasonCodes), JSON.stringify(signed.features), supersedesId, recordHash, at],
        );
        return id;
      };

      const window = { lower: '2020-01-01T00:00:00.000Z', upper: '2099-01-01T00:00:00.000Z' };

      // 1. Negative case first: forged assessment fails closed with zero wallet/rebate/penalty mutations.
      await pool.query(
        `insert into ads_event_assessments(id,event_id,campaign_id,request_id,actor_id,policy_version,outcome,reason_codes,features,supersedes_id,record_hash,key_id,created_at)
         values ($1,$2,$3,$4,$5,'policy-v1','invalid','["forged"]'::jsonb,'{}'::jsonb,null,$6,'evidence-v1',$7)`,
        [randomUUID(), click1.event.id, f.campaign.id, randomUUID(), reviewer, 'a'.repeat(64), new Date('2026-01-06T01:00:00.000Z')],
      );
      await expect(applyEventCashRebates(db, window)).rejects.toThrow(/Invalid assessment evidence signature/);
      expect((await pool.query('select balance_usd_cents from billing_wallets where user_id=$1', [owner])).rows[0].balance_usd_cents).toBe(1000);
      expect((await pool.query('select count(*)::int as c from ads_settlement_rebates')).rows[0].c).toBe(0);

      // 2. Valid signed invalidation of click1 ONLY -> advertiser rebated 200c (wallet 1000 -> 1200), carry adjusted cleanly, penalty=110c created, click2 remains valid!
      const invClick1Id = await signCashAssessment(click1.event.id, 'invalid', null, new Date('2026-01-06T02:00:00.000Z'));
      const reb1 = await applyEventCashRebates(db, window);
      expect(reb1.rebatesApplied).toBe(1);
      expect(reb1.rebateUsdCents).toBe(200);
      expect(reb1.penaltiesCreatedUsdCents).toBe(110);

      expect((await pool.query('select balance_usd_cents from billing_wallets where user_id=$1', [owner])).rows[0].balance_usd_cents).toBe(1200);
      expect(Number((await pool.query('select consumed_usd_cents from ads_campaign_escrows where campaign_id=$1', [f.campaign.id])).rows[0].consumed_usd_cents)).toBe(400);
      const carryAfterReb = (await pool.query('select billed_usd_cents, publisher_usd_cents, commission_pool_usd_cents, carry_nanos from ads_settlement_carries')).rows[0];
      expect({
        billed: carryAfterReb.billed_usd_cents,
        pub: carryAfterReb.publisher_usd_cents,
        comm: carryAfterReb.commission_pool_usd_cents,
        nanos: String(carryAfterReb.carry_nanos),
      }).toEqual({ billed: 200, pub: 110, comm: 30, nanos: '0' });

      const interactionStates = (await pool.query('select id, is_valid from ads_interactions')).rows;
      const validById = new Map(interactionStates.map((r: any) => [r.id, r.is_valid]));
      expect(validById.get(click1.event.id)).toBe(false);
      expect(validById.get(click2.event.id)).toBe(true);

      // Repeat rebate call is idempotent (still 1200c advertiser, 1 rebate row)
      const rebRepeat = await applyEventCashRebates(db, window);
      expect(rebRepeat.rebatesApplied).toBe(0);
      expect((await pool.query('select balance_usd_cents from billing_wallets where user_id=$1', [owner])).rows[0].balance_usd_cents).toBe(1200);

      // 3. Clearing valid sibling click2 succeeds despite click1's invalidation proof AND automatically recovers click1's 110c penalty!
      const prep2 = await clearance.prepare(preparer, item2Id, 'ev-clear-2');
      const clr2 = await clearance.approve(reviewer, item2Id, prep2.draftId);
      expect(clr2.status).toBe('cleared');

      const pubWalletAfterClear2 = (await pool.query('select balance_usd_cents from billing_wallets where user_id=$1', [f.publisher])).rows[0].balance_usd_cents;
      expect(pubWalletAfterClear2).toBe(110); // 110 + 110 - 110 offset = 110c net!
      const penaltyRow = (await pool.query("select status, recovered_amount_usd_cents, penalty_amount_usd_cents from ads_promoter_penalties where reason_code='invalidated_click_event'")).rows[0];
      expect({ status: penaltyRow.status, recovered_amount_usd_cents: Number(penaltyRow.recovered_amount_usd_cents), penalty_amount_usd_cents: Number(penaltyRow.penalty_amount_usd_cents) }).toEqual({ status: 'fully_recovered', recovered_amount_usd_cents: 110, penalty_amount_usd_cents: 110 });

      // 4. Overturn click1 back to eligible: first test fail-closed when advertiser wallet has < 200c.
      await signCashAssessment(click1.event.id, 'eligible', invClick1Id, new Date('2026-01-06T03:00:00.000Z'));
      await pool.query('update billing_wallets set balance_usd_cents = 50 where user_id = $1', [owner]);
      const restDeferred = await restoreOverturnedEventCash(db, window);
      expect(restDeferred.deferredInsufficientBalance).toBe(1);
      expect(restDeferred.restoredCount).toBe(0);
      expect((await pool.query('select balance_usd_cents from billing_wallets where user_id=$1', [owner])).rows[0].balance_usd_cents).toBe(50);

      // Fund advertiser wallet (250c) and run restore: debits 200c, refunds promoter +110c recovered penalty, restores carry & interaction!
      await pool.query('update billing_wallets set balance_usd_cents = 250 where user_id = $1', [owner]);
      const [claim] = await db.select().from(schema.adsSettlementClaims)
        .where(eq(schema.adsSettlementClaims.interactionId, click1.event.id));
      const reviewId = randomUUID();
      await db.insert(schema.billingProviderEvents).values({
        id: reviewId, provider: 'paystack', eventType: 'internal.ad.rejection',
        reference: `internal.ad.rejection:${claim.escrowId}:${claim.promoterId}:${reviewId}`,
        processed: true, processedAt: new Date(), rawPayload: { fixture: true },
      });
      const blockedRestore = await restoreOverturnedEventCash(db, window);
      expect(blockedRestore).toMatchObject({ restoredCount: 0, skippedFullChainRejected: 1 });
      expect((await pool.query('select balance_usd_cents from billing_wallets where user_id=$1', [owner])).rows[0].balance_usd_cents).toBe(250);
      expect((await pool.query('select balance_usd_cents from billing_wallets where user_id=$1', [f.publisher])).rows[0].balance_usd_cents).toBe(110);
      expect((await pool.query('select is_valid from ads_interactions where id=$1', [click1.event.id])).rows[0].is_valid).toBe(false);
      await db.update(schema.billingProviderEvents).set({ errorMessage: 'review_dismissed' })
        .where(eq(schema.billingProviderEvents.id, reviewId));

      const restApplied = await restoreOverturnedEventCash(db, window);
      expect(restApplied.restoredCount).toBe(1);
      expect(restApplied.restoredDebitUsdCents).toBe(200);
      expect(restApplied.promoterCreditedUsdCents).toBe(110);

      expect((await pool.query('select balance_usd_cents from billing_wallets where user_id=$1', [owner])).rows[0].balance_usd_cents).toBe(50);
      expect((await pool.query('select balance_usd_cents from billing_wallets where user_id=$1', [f.publisher])).rows[0].balance_usd_cents).toBe(220);
      expect((await pool.query('select is_valid from ads_interactions where id=$1', [click1.event.id])).rows[0].is_valid).toBe(true);
      const carryAfterRestore = (await pool.query('select billed_usd_cents, publisher_usd_cents, commission_pool_usd_cents from ads_settlement_carries')).rows[0];
      expect(carryAfterRestore).toEqual({ billed_usd_cents: 400, publisher_usd_cents: 220, commission_pool_usd_cents: 60 });

      // Subsequent click3 still settles cleanly through AdSettlementService!
      const click3 = await f.add(2);
      expect(click3.event.id).toBeDefined();
      await f.svc.settle(f.campaign.id, randomUUID(), new Date());
      const carryFinal = (await pool.query('select billed_usd_cents from ads_settlement_carries')).rows[0];
      expect(carryFinal.billed_usd_cents).toBe(600);
    } finally {
      if (prevSecret === undefined) delete process.env.ADS_EVIDENCE_HASH_SECRET;
      else process.env.ADS_EVIDENCE_HASH_SECRET = prevSecret;
      if (prevKeyId === undefined) delete process.env.ADS_EVIDENCE_HASH_KEY_ID;
      else process.env.ADS_EVIDENCE_HASH_KEY_ID = prevKeyId;
    }
  });

  test('PLAN0114 real PostgreSQL distributed cron leases, fencing tokens, heavy deferral, and report-only audits', async () => {
    const registry = new CronJobRegistry();
    const stateRepo = new CronJobStateRepository(db as any);

    const replica1 = new CronExecutionCoordinator(registry, stateRepo, 'pg-replica-1');
    const replica2 = new CronExecutionCoordinator(registry, stateRepo, 'pg-replica-2');
    const replica3 = new CronExecutionCoordinator(registry, stateRepo, 'pg-replica-3');

    await replica1.onModuleInit();

    // 1. Three replicas race on the same job against real PostgreSQL: only 1 wins the lease
    // The winner keeps the lease until both others have been refused. Without that, a slow
    // replica can ask after the winner has finished and correctly get its own turn.
    let executionCount = 0, refused = 0, bothRefused = () => {};
    const othersRefused = new Promise<void>((done) => { bothRefused = done; });
    const holdLease = () => Promise.race([othersRefused, new Promise((r) => setTimeout(r, 3000))]);
    const countRefusal = <T extends { status: string }>(outcome: T) => {
      if (outcome.status === 'SKIPPED_LOCKED' && ++refused === 2) bothRefused();
      return outcome;
    };
    const raceOutcomes = await Promise.all([
      replica1.run('ads.cpc.processing', async (ctx) => {
        executionCount++;
        await holdLease();
        await ctx.assertLeaseOwnership();
        return { processedCount: 7, summary: { winner: ctx.instanceId } };
      }).then(countRefusal),
      replica2.run('ads.cpc.processing', async () => {
        executionCount++;
        await holdLease();
        return { processedCount: 99 };
      }).then(countRefusal),
      replica3.run('ads.cpc.processing', async () => {
        executionCount++;
        await holdLease();
        return { processedCount: 99 };
      }).then(countRefusal),
    ]);

    expect(raceOutcomes.filter((o) => o.status === 'COMPLETED')).toHaveLength(1);
    expect(raceOutcomes.filter((o) => o.status === 'SKIPPED_LOCKED')).toHaveLength(2);
    expect(executionCount).toBe(1);

    // 2. Expired lease recovery and fencing token enforcement against real PostgreSQL
    let zombieWriteCommitted = false;
    const zombieOutcome = await replica1.run('ads.cpc.processing', async (ctx1) => {
      expect(ctx1.fencingToken).toBe(2);
      // Force lease expiry in PostgreSQL to simulate a stalled container
      await pool.query(
        "UPDATE ads_cron_job_state SET lease_expires_at = clock_timestamp() - interval '5 seconds' WHERE job_key = 'ads.cpc.processing'",
      );

      // Replica 2 recovers the expired lease with fencing token 3
      const recovered = await replica2.run('ads.cpc.processing', async (ctx2) => {
        expect(ctx2.fencingToken).toBe(3);
        await ctx2.saveCheckpoint({ owner: 'pg-replica-2', token: 3 });
        return { processedCount: 2 };
      });
      expect(recovered.status).toBe('COMPLETED');

      // Replica 1 now attempts to save a checkpoint with stale fencing token 2 -> must throw CronLeaseLostError!
      await ctx1.saveCheckpoint({ owner: 'zombie-replica-1', token: 2 });
      zombieWriteCommitted = true;
      return { processedCount: 1 };
    });

    expect(zombieOutcome.status).toBe('FAILED');
    expect((zombieOutcome as any).error).toContain('Cron lease ownership lost or expired');
    expect(zombieWriteCommitted).toBe(false);

    const cpRow = (
      await pool.query(
        "SELECT fencing_token, last_completed_checkpoint FROM ads_cron_job_state WHERE job_key = 'ads.cpc.processing'",
      )
    ).rows[0];
    expect(Number(cpRow.fencing_token)).toBe(3);
    expect(cpRow.last_completed_checkpoint).toEqual({ owner: 'pg-replica-2', token: 3 });

    // 3. Heavy job capacity deferral & recovery on real PostgreSQL
    let releaseCpc!: () => void;
    const cpcHold = new Promise<void>((resolve) => {
      releaseCpc = resolve;
    });
    const activeCpcPromise = replica1.run('ads.cpc.processing', async () => {
      await cpcHold;
      return { processedCount: 1 };
    });

    // Wait briefly until replica1 acquires the PostgreSQL lease
    for (let i = 0; i < 20; i++) {
      const lockCheck = await pool.query(
        "SELECT lease_owner FROM ads_cron_job_state WHERE job_key = 'ads.cpc.processing'",
      );
      if (lockCheck.rows[0]?.lease_owner === 'pg-replica-1') break;
      await new Promise((r) => setTimeout(r, 15));
    }

    const deferredAudit = await replica2.run(
      'ads.audit.rolling72h',
      async () => ({ processedCount: 10 }),
      {
        deferralWindow: {
          lower: '2026-01-01T00:00:00.000Z',
          upper: '2026-01-01T06:00:00.000Z',
        },
      },
    );
    expect(deferredAudit.status).toBe('DEFERRED_CAPACITY');

    releaseCpc();
    await activeCpcPromise;

    // 4. Execute RollingFraudAuditJob, Day15AuditJob, Day30AuditJob via AdsCronSchedulerService in REPORT_ONLY mode
    const cpcJob = new CpcProcessingJob(
      db as any,
      registry,
      new TrafficQualityJob(db as any),
      new RewardsReconciliationJob(db as any),
    );
    const scheduler = new AdsCronSchedulerService(
      replica1,
      registry,
      stateRepo,
      cpcJob,
      new TrafficQualityJob(db as any),
      new RollingFraudAuditJob(db as any),
      new Day15AuditJob(db as any),
      new Day30AuditJob(db as any),
      new RewardsReconciliationJob(db as any),
    );

    const prevStart = process.env.ADS_CPC_PROCESSOR_START;
    process.env.ADS_CPC_PROCESSOR_START = '2026-01-01T00:00:00.000Z';
    try {
      const triggerTime = new Date('2026-01-01T12:00:00.000Z');
      const r6h = await scheduler.auditRecentTraffic({ triggerTime });
      const r15d = await scheduler.auditDay15({ triggerTime });
      const r30d = await scheduler.auditDay30({ triggerTime });

      expect(r6h.status).toBe('COMPLETED');
      expect(r15d.status).toBe('COMPLETED');
      expect(r30d.status).toBe('COMPLETED');

      const auditRows = await pool.query(
        'SELECT audit_level, status, notes FROM ads_deep_audit_runs ORDER BY run_number',
      );
      expect(auditRows.rows.length).toBeGreaterThanOrEqual(6);
      for (const row of auditRows.rows) {
        expect(JSON.parse(row.notes).mode).toBe('report-only');
      }
      expect(
        (await pool.query("SELECT count(*)::int AS count FROM billing_transactions WHERE type='ads_spend'")).rows[0]
          .count,
      ).toBe(0);

      // 5. Verify SchedulingMonitorController health snapshot over real PostgreSQL
      const monitor = new SchedulingMonitorController(scheduler);
      const health = await monitor.getSchedulingHealth();
      expect(health.status).toBe('success');
      expect(health.data.jobs).toHaveLength(6);
      expect(health.data.recentRuns.length).toBeGreaterThan(0);
    } finally {
      if (prevStart === undefined) delete process.env.ADS_CPC_PROCESSOR_START;
      else process.env.ADS_CPC_PROCESSOR_START = prevStart;
    }
  });

  test('PLAN0113 adaptive hourly pacing enforces dynamic WAT ceiling concurrently and resets at WAT midnight', async () => {
    const priorBurst = process.env.ADS_ADAPTIVE_PACING_MAX_BURST;
    try {
      process.env.ADS_ADAPTIVE_PACING_MAX_BURST = '3';

      const submissionId = randomUUID();
      const [campaign] = await db
        .insert(schema.adsCampaigns)
        .values({
          advertiserId: owner,
          title: 'PLAN0113 adaptive integration fixture',
          budgetUsdCents: 2000,
          remainingBudgetUsdCents: 2000,
          dailyBudgetUsdCents: 1000,
          hourlyPacingUsdCents: 21,
          costPerClickUsdCents: 10,
          costPerImpressionUsdCents: 50,
          status: 'paused',
          moderationStatus: 'approved',
          pricingVersion: 2,
          pricingModel: 'cpc',
          contentRevision: 1,
          approvedRevision: 1,
          currentSubmissionId: submissionId,
          approvedSubmissionId: submissionId,
        })
        .returning();
      await db.insert(schema.billingWallets).values({ userId: owner, balanceUsdCents: 5000 });
      await new CampaignEscrowService(db).change(owner, campaign.id, 'reserve', undefined, 'active');

      const publisher = randomUUID();
      await pool.query("insert into users(id,email,status) values($1,'p113-pub@example.test','ACTIVE')", [publisher]);
      const [promoter] = await db.insert(schema.adsPromoters).values({ userId: publisher, type: 'INDIVIDUAL', trustScore: 90 }).returning();
      const [stack] = await db.insert(schema.adsCreativeStacks).values({ campaignId: campaign.id, name: 'Stack #1', position: 1 }).returning();
      const [creative] = await db.insert(schema.adsCreatives).values({
        campaignId: campaign.id,
        adStackId: stack.id,
        headline: 'Adaptive Ad',
        destinationUrl: 'https://plan0113.example.test',
        status: 'active',
        reviewStatus: 'approved',
        adFormat: 'banner',
        adType: 'image',
      }).returning();
      const [site] = await db.insert(schema.adsPromoterWebsites).values({
        promoterId: promoter.id,
        url: 'https://plan0113.example.test',
        domain: 'plan0113.example.test',
        verificationToken: randomUUID(),
        verificationMethod: 'dns_txt',
        verificationStatus: 'verified',
        verificationExpiresAt: new Date(Date.now() + 86400000),
        policyStatus: 'approved',
        trustScore: 90,
      }).returning();
      const [slot] = await db.insert(schema.adstationSlots).values({
        websiteId: site.id,
        promoterId: promoter.id,
        name: 'PLAN0113 integration slot',
        slotTagId: 'cf-slot-plan0113-adaptive',
        slotType: 'network',
        format: 'banner',
        lifecycleStatus: 'active',
        installationStatus: 'verified',
        allowedAdTypes: '["image"]',
        isActive: true,
      }).returning();

      const now = new Date();
      // 1. Insert yesterday WAT reservation ($9.50) — must be excluded by Africa/Lagos midnight reset.
      const watBoundaryResult = await pool.query(
        "select (date_trunc('day', now() AT TIME ZONE 'Africa/Lagos') AT TIME ZONE 'Africa/Lagos' - interval '2 hours') as yesterday_wat",
      );
      await db.insert(schema.adsOpportunityReservations).values({
        opportunityId: randomUUID(),
        campaignId: campaign.id,
        pricingModel: 'cpc',
        reservedNanos: 9_500_000_000n,
        state: 'ISSUED',
        expiresAt: new Date(Date.now() + 60000),
        createdAt: new Date(watBoundaryResult.rows[0].yesterday_wat),
      });

      // 2. Compute deterministic current-WAT-hour adaptive allowance ($10/day vs $0.21/hr is always > $0.21/hr).
      const effectiveAllowance = computeEffectiveHourlyAllowanceNanos({
        dailyBudgetUsdCents: 1000,
        hourlyPacingUsdCents: 21,
        dailyUsedNanos: 0n,
        hourlyUsedNanos: 0n,
        now,
        maxBurstMultiplier: 3n,
      });
      if (effectiveAllowance == null) throw new Error('Expected non-null effective allowance');
      expect(effectiveAllowance).toBeGreaterThan(210_000_000n);

      // Seed current hour to leave exact 150,000,000n ($0.15) headroom: 1x $0.10 fits, 2nd rejects.
      await db.insert(schema.adsOpportunityReservations).values({
        opportunityId: randomUUID(),
        campaignId: campaign.id,
        pricingModel: 'cpc',
        reservedNanos: effectiveAllowance - 150_000_000n,
        state: 'ISSUED',
        expiresAt: new Date(Date.now() + 60000),
      });

      const opportunitySvc = new AdOpportunityService(db);
      const makeReserveInput = (idx: number) => {
        const opportunityId = randomUUID();
        return {
          serveBefore: new Date(Date.now() + 9000).toISOString(),
          opportunityId,
          campaignId: campaign.id,
          creativeId: creative.id,
          submissionId,
          contentRevision: 1,
          promoterId: promoter.id,
          websiteId: site.id,
          slotId: slot.id,
          policyVersion: 'auction-v1',
          priceNanos: '100000000',
          clearingPriceMicros: 1500000,
          visitorKey: `${idx}`.repeat(64).slice(0, 64),
          cpcVisitorKey: `c${idx}`.repeat(32).slice(0, 64),
          ipHash: `${idx}`.repeat(16).slice(0, 16),
          decision: {
            requestId: opportunityId,
            slotHandle: slot.slotTagId,
            policyVersion: 'auction-v1',
            bidderGroupingMode: 'advertiser',
            tieSeed: `tie-${idx}`,
            candidateCount: 1,
            eligibleGroupCount: 1,
            evaluatedCandidates: [{ campaignId: campaign.id, creativeId: creative.id, bidderGroupKey: `owner:${owner}`, pricingModel: 'cpc', bidUsdCents: 10, scoreMicros: 1500000, tieDigest: '0'.repeat(64) }],
            excludedCandidates: [],
            winnerCampaignId: campaign.id,
            winnerCreativeId: creative.id,
            runnerUpCampaignId: null,
            pricingModel: 'cpc',
            clearingPriceMicros: 1500000,
            billingPriceNanos: '100000000',
          },
        };
      };

      // 3. Concurrency race: 4 simultaneous calls contend for 1 remaining $0.10 slot above static $0.21 cap.
      const outcomes = await Promise.allSettled([
        opportunitySvc.reserve(makeReserveInput(1)),
        opportunitySvc.reserve(makeReserveInput(2)),
        opportunitySvc.reserve(makeReserveInput(3)),
        opportunitySvc.reserve(makeReserveInput(4)),
      ]);
      const fulfilled = outcomes.filter((r) => r.status === 'fulfilled');
      const rejected = outcomes.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(3);
      for (const failure of rejected) {
        const body = typeof failure.reason?.getResponse === 'function' ? failure.reason.getResponse() : failure.reason;
        expect(body).toMatchObject({
          statusCode: 409,
          code: 'HOURLY_PACING_EXHAUSTED',
          capacityDetails: {
            limitType: 'hourly_pacing',
            pacingMode: 'adaptive',
            baseHourlyAllowanceNanos: '210000000',
          },
        });
      }

      // 4. Daily hard cap beats hourly allowance when daily budget remaining < $0.10.
      const heldCountBeforeDailyCap = (
        await pool.query("select count(*)::int n from ads_opportunity_reservations where campaign_id=$1 and state='HELD'", [campaign.id])
      ).rows[0].n;
      expect(heldCountBeforeDailyCap).toBe(1);
      const todaySumRow = (
        await pool.query(
          "select coalesce(sum(reserved_nanos),0)::text total from ads_opportunity_reservations where campaign_id=$1 and created_at >= date_trunc('day', now() AT TIME ZONE 'Africa/Lagos') AT TIME ZONE 'Africa/Lagos' and state in ('HELD','ISSUED','CLAIMED')",
          [campaign.id],
        )
      ).rows[0];
      const remainingDailyNanos = 10_000_000_000n - BigInt(todaySumRow.total);
      if (remainingDailyNanos > 50_000_000n) {
        await db.insert(schema.adsOpportunityReservations).values({
          opportunityId: randomUUID(),
          campaignId: campaign.id,
          pricingModel: 'cpc',
          reservedNanos: remainingDailyNanos - 50_000_000n,
          state: 'ISSUED',
          expiresAt: new Date(Date.now() + 60000),
        });
      }
      await expect(opportunitySvc.reserve(makeReserveInput(5))).rejects.toMatchObject({
        response: expect.objectContaining({ code: 'DAILY_BUDGET_EXHAUSTED' }),
      });
      const heldCountAfterDailyCap = (
        await pool.query("select count(*)::int n from ads_opportunity_reservations where campaign_id=$1 and state='HELD'", [campaign.id])
      ).rows[0].n;
      expect(heldCountAfterDailyCap).toBe(1);
    } finally {
      if (priorBurst === undefined) delete process.env.ADS_ADAPTIVE_PACING_MAX_BURST;
      else process.env.ADS_ADAPTIVE_PACING_MAX_BURST = priorBurst;
    }
  });

});
