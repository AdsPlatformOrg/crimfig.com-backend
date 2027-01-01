import { randomUUID } from 'crypto';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '@crimfig/database/schema';
import { requireServiceSchema } from '../../../database/schema/service-readiness';
import { OpportunityClient } from '../../../api/ads-api/src/modules/billing/opportunity-client';
import { AuctionEngineService } from '../../../api/ads-api/src/modules/delivery/auction-engine.service';
import { DeliveryService } from '../../../api/ads-api/src/modules/delivery/delivery.service';
import { EvidenceService } from '../../../api/ads-api/src/modules/delivery/evidence.service';
import { ImpressionTokenService } from '../../../api/ads-api/src/modules/delivery/impression-token.service';
import { eventPriceNanos, reservePriceMicrosForModel } from '../../../api/ads-api/src/modules/delivery/pricing-contract';
import { TrafficQualityController } from '../../../api/ads-api/src/modules/delivery/traffic-quality.controller';
import { recoverTrustScores } from '../../../api/ads-api/src/modules/delivery/trust-score';
import { CronJobRegistry } from '../../../api/ads-api/src/modules/scheduling/cron-job-registry';
import { CpcProcessingJob } from '../../../api/ads-api/src/modules/scheduling/jobs/cpc-processing.job';
import { TrafficQualityJob } from '../../../api/ads-api/src/modules/scheduling/jobs/traffic-quality.job';
import { FraudRulesService } from '../../../api/ads-api/src/modules/verification/fraud-rules.service';
import { visitorLimitReason } from '../../../api/ads-api/src/modules/verification/visitor-limits';
import { AdClearanceService } from '../../../api/billing-api/src/modules/ecosystem/ad-clearance.service';
import { AdOpportunityService } from '../../../api/billing-api/src/modules/ecosystem/ad-opportunity.service';
import { CampaignEscrowService } from '../../../api/billing-api/src/modules/ecosystem/campaign-escrow.service';

const run = process.env.PLAN0190_PG_URL ? describe : describe.skip;
const UA = 'Mozilla/5.0 (Linux; Android 14) Chrome/130';

/** Real migrations, real services, simulated visitors. Only the HTTP hop between Ads and Billing is replaced. */
run('PLAN-0190 click protection on PostgreSQL', () => {
  const saved = { ...process.env };
  let pool: Pool, db: any, billing: AdOpportunityService, controller: TrafficQualityController, staff: string;
  const tokens = () => new ImpressionTokenService();
  const newServer = () => new DeliveryService(db, tokens(), new AuctionEngineService(), new FraudRulesService(), undefined, new EvidenceService(db, {} as any));
  const user = async () => {
    const id = randomUUID();
    await pool.query("insert into users(id,email,status) values($1,$2,'ACTIVE')", [id, `${id}@example.test`]);
    return id;
  };
  const one = async (query: string, params: any[] = []) => (await pool.query(query, params)).rows[0];
  const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

  beforeAll(async () => {
    const url = new URL(process.env.PLAN0190_PG_URL!);
    if (url.hostname !== '127.0.0.1' || url.port !== '25453' || url.pathname !== '/plan0009_test' || url.username !== 'plan0009test') throw Error('Refusing non-disposable database');
    Object.assign(process.env, {
      ADS_IMPRESSION_SIGNING_KEY: 'plan0190-local-impression-signing-key', ADS_EVIDENCE_HASH_SECRET: 'plan0190-local-evidence-secret-32-bytes',
      ADS_CPC_PROCESSOR_START: new Date(Date.now() - 3600_000).toISOString(),
    });
    for (const key of ['ADS_TRAFFIC_ASSESSMENT_POLICY_VERSION', 'ADS_CPC_PROCESSOR_ACTOR', 'ADS_IN_PROCESS_CRON_ENABLED', 'ADS_TRAFFIC_QUALITY_CRON_ENABLED', 'ADS_CRON_TRAFFIC_QUALITY_ENABLED']) delete process.env[key];
    pool = new Pool({ connectionString: url.href, max: 12 });
    db = drizzle(pool, { schema });
    billing = new AdOpportunityService(db);
    controller = new TrafficQualityController(db);
    staff = await user();
    jest.spyOn(OpportunityClient.prototype, 'claim').mockImplementation((id: string, event: string) => billing.claim(id, event) as any);
    jest.spyOn(OpportunityClient.prototype, 'reject').mockImplementation((id: string, event: string) => billing.reject(id, event) as any);
  }, 30000);
  afterAll(async () => { jest.restoreAllMocks(); process.env = saved; await pool?.end(); });

  async function site(owner?: string) {
    const userId = owner ?? await user();
    let [promoter] = await db.select().from(schema.adsPromoters).where((await import('drizzle-orm')).eq(schema.adsPromoters.userId, userId));
    promoter ??= (await db.insert(schema.adsPromoters).values({ userId, type: 'WEBSITE' }).returning())[0];
    const domain = `${randomUUID()}.example.test`;
    const [website] = await db.insert(schema.adsPromoterWebsites).values({ promoterId: promoter.id, url: `https://${domain}`, domain, verificationToken: randomUUID(), verificationMethod: 'dns_txt',
      verificationStatus: 'verified', verificationExpiresAt: new Date(Date.now() + 86400000), policyStatus: 'approved' }).returning();
    const [slot] = await db.insert(schema.adstationSlots).values({ websiteId: website.id, promoterId: promoter.id, name: 'Slot', slotTagId: `cf-slot-${randomUUID()}`, slotType: 'network', format: 'banner',
      lifecycleStatus: 'active', installationStatus: 'verified', isActive: true }).returning();
    return { userId, promoter, website, slot };
  }
  async function campaign() {
    const advertiserId = await user(), submissionId = randomUUID();
    await db.insert(schema.billingWallets).values({ userId: advertiserId, balanceUsdCents: 100000 });
    const [row] = await db.insert(schema.adsCampaigns).values({ advertiserId, title: 'Fixture', budgetUsdCents: 50000, remainingBudgetUsdCents: 50000, status: 'paused', moderationStatus: 'approved', pricingVersion: 2, pricingModel: 'cpc',
      costPerClickUsdCents: 100, contentRevision: 1, approvedRevision: 1, currentSubmissionId: submissionId, approvedSubmissionId: submissionId }).returning();
    await new CampaignEscrowService(db).change(advertiserId, row.id, 'reserve', undefined, 'active');
    const [stack] = await db.insert(schema.adsCreativeStacks).values({ campaignId: row.id, name: 'Stack', position: 1 }).returning();
    const [creative] = await db.insert(schema.adsCreatives).values({ campaignId: row.id, adStackId: stack.id, headline: 'Ad', adType: 'image', adFormat: 'banner', imageUrl: 'https://cdn.example.test/a.png',
      destinationUrl: 'https://advertiser.example.test/', status: 'active', reviewStatus: 'approved' }).returning();
    return { ...row, creative, submissionId };
  }
  /** Stored observations are immutable, so the test moves time with triggers off on one connection. */
  async function age(s: { website: { id: string } }, hours: number) {
    const client = await pool.connect();
    try {
      await client.query("set session_replication_role='replica'");
      await client.query('update ads_interactions set created_at=created_at-make_interval(hours=>$2) where website_id=$1', [s.website.id, hours]);
    } finally { await client.query("set session_replication_role='origin'"); client.release(); }
  }
  type Site = Awaited<ReturnType<typeof site>>; type Campaign = Awaited<ReturnType<typeof campaign>>;
  /** Shows a paid ad to one visitor through Billing's real reserve and issue steps. */
  async function show(s: Site, c: Campaign, ip: string) {
    const opportunityId = randomUUID(), clearingPriceMicros = reservePriceMicrosForModel('cpc'), priceNanos = eventPriceNanos('cpc', clearingPriceMicros).toString();
    const held = await billing.reserve({ serveBefore: new Date(Date.now() + 9000).toISOString(), opportunityId, campaignId: c.id, creativeId: c.creative.id, submissionId: c.submissionId, contentRevision: 1,
      promoterId: s.promoter.id, websiteId: s.website.id, slotId: s.slot.id, policyVersion: 'auction-v1', priceNanos, clearingPriceMicros, visitorKey: randomUUID().replace(/-/g, '').repeat(2), ipHash: tokens().hashIp(ip),
      decision: { requestId: opportunityId, winnerCampaignId: c.id, winnerCreativeId: c.creative.id, clearingPriceMicros, billingPriceNanos: priceNanos, policyVersion: 'auction-v1', bidderGroupingMode: 'advertiser', tieSeed: 'fixture', candidateCount: 1, eligibleGroupCount: 1, evaluatedCandidates: [], excludedCandidates: [] } } as any) as any;
    const issued = await billing.issue(held.reservationId, held.bindingFingerprint) as any;
    const token = tokens().generateToken({ servedId: issued.serveId, placementId: '00000000-0000-4000-8000-00000000cf03', campaignId: c.id, creativeId: c.creative.id, promoterId: s.promoter.id, ipHash: tokens().hashIp(ip) });
    return { token, ip, serveId: issued.serveId as string, reservationId: held.reservationId as string };
  }
  const click = (ad: { token: string; ip: string }, server = newServer()) => server.handleClick(ad.token, ad.ip, UA);
  const clicksOn = async (s: Site) => (await pool.query("select is_valid, invalid_reason from ads_interactions where website_id=$1 and type='click' order by created_at", [s.website.id])).rows;
  const billed = async (s: Site) => (await one('select count(*)::int n from ads_settlement_claims c join ads_serves s on s.id=c.serve_id where s.website_id=$1', [s.website.id])).n;
  const context = (): any => ({ jobKey: 'ads.cpc.processing', mode: 'ACTIVE', triggerTime: new Date(), deadlineAt: new Date(Date.now() + 60000), lastCheckpoint: null, assertLeaseOwnership: async () => undefined, saveCheckpoint: async () => undefined });
  async function cycle(...campaigns: Campaign[]) {
    process.env.ADS_CPC_PROCESSOR_CAMPAIGNS = campaigns.map((c) => c.id).join(',');
    return new CpcProcessingJob(db, new CronJobRegistry(), new TrafficQualityJob(db), { execute: async () => ({ summary: {} }) } as any).execute(context());
  }
  /** 12 people open the page and 10 of them click the same advertiser. */
  async function group(s: Site, c: Campaign, net = 1) {
    const ads = [];
    for (let i = 1; i <= 12; i++) ads.push(await show(s, c, `10.${net}.${i}.7`));
    const server = newServer();
    for (const ad of ads) await server.logInteraction({ impToken: ad.token, type: 'impression', clientIp: ad.ip, userAgent: UA });
    await wait(350);
    for (const ad of ads.slice(0, 10)) await click(ad, server);
    return ads;
  }

  test('the migrated database has everything both services require', async () => {
    await requireServiceSchema(db, 'ads');
    await requireServiceSchema(db, 'billing');
  });

  test('PLAN0205 the switch starts on; turning it off stops new paid ads but still charges for ads already shown', async () => {
    expect(await one("select enabled, is_locked_off from program_feature_switches where key='paid_ads'")).toEqual({ enabled: true, is_locked_off: false });
    const s = await site(), c = await campaign();
    const shown = await show(s, c, '203.0.113.77');
    const issue = billing.issue.bind(billing);
    const turn = (enabled: boolean) => pool.query("update program_feature_switches set enabled=$1 where key='paid_ads'", [enabled]);
    try {
      // Switched off between the reservation and the issue: Billing checks again and issues nothing.
      jest.spyOn(billing, 'issue').mockImplementationOnce(async (id, fingerprint) => { await turn(false); return issue(id, fingerprint); });
      await expect(show(s, c, '203.0.113.78')).rejects.toMatchObject({ response: { code: 'PAID_ADS_OFF' } });
      await expect(show(s, c, '203.0.113.79')).rejects.toMatchObject({ response: { code: 'PAID_ADS_OFF' } });
      expect((await one('select count(*)::int n from ads_serves where website_id=$1', [s.website.id])).n).toBe(1);
      await wait(350);
      await click(shown);
      await cycle(c);
      expect(await billed(s)).toBe(1);
    } finally { await turn(true); }
    await expect(show(s, c, '203.0.113.80')).resolves.toMatchObject({ serveId: expect.any(String) });
  }, 30000);

  test('the click ID in a tracked campaign link is the one saved with the click; other campaigns get a clean link', async () => {
    const s = await site(), tracked = await campaign(), plain = await campaign();
    await pool.query('update ads_campaigns set conversion_tracking_enabled = true where id = $1', [tracked.id]);
    const ads = [await show(s, tracked, '203.0.113.31'), await show(s, plain, '203.0.113.32')];
    await wait(350);
    const page = await click(ads[0]);
    const saved = await one('select click_id from ads_clicks where campaign_id = $1', [tracked.id]);
    expect(page).toBe(`https://advertiser.example.test/?cf_click=${saved.click_id}`);
    expect(await click(ads[1])).toBe('https://advertiser.example.test/');
    expect(await one('select count(*)::int n from ads_clicks where campaign_id = $1', [plain.id])).toEqual({ n: 1 });
  });

  test('5 devices on one router: only 1 is paid, even at the same moment on different servers', async () => {
    const s = await site(), c = await campaign();
    const ads = [];
    for (let i = 0; i < 5; i++) ads.push(await show(s, c, '203.0.113.9'));
    await wait(350);
    const pages = await Promise.all(ads.map((ad) => click(ad)));
    expect(pages.every((page) => page === 'https://advertiser.example.test/')).toBe(true);
    const rows = await clicksOn(s);
    expect(rows).toHaveLength(5);
    expect(rows.filter((row) => row.is_valid)).toHaveLength(1);
    expect(rows.filter((row) => row.invalid_reason === 'SAME_NETWORK_CLICK')).toHaveLength(4);
    await cycle(c);
    expect(await billed(s)).toBe(1);
  }, 30000);

  test('the rule survives a restart, ends after 24 hours, and does not reach other websites or campaigns', async () => {
    const s = await site(), other = await site(), c = await campaign(), second = await campaign(), ip = '203.0.113.10';
    const first = await show(s, c, ip), later = await show(s, c, ip), elsewhere = await show(other, c, ip), next = await show(s, second, ip), nextDay = await show(s, c, ip);
    await wait(350);
    await click(first);
    await age(s, 2);
    await click(later); await click(elsewhere); await click(next);
    expect((await clicksOn(s)).map((row) => row.invalid_reason)).toEqual([null, 'SAME_NETWORK_CLICK', null]);
    expect((await clicksOn(other)).map((row) => row.is_valid)).toEqual([true]);
    await age(s, 23);
    await click(nextDay);
    expect((await clicksOn(s)).at(-1).is_valid).toBe(true);
  }, 30000);

  test('hourly limits are counted per website and per kind of view', async () => {
    const s = await site(), other = await site(), hash = 'b'.repeat(64);
    await pool.query(`insert into ads_interactions(promoter_id,website_id,type,is_valid,keyed_ip_hash,created_at)
      select $1,$2,'render',true,$3,now()-interval '5 minutes' from generate_series(1,25)`, [s.promoter.id, s.website.id, hash]);
    await pool.query(`insert into ads_interactions(promoter_id,website_id,type,is_valid,keyed_ip_hash,created_at)
      select $1,$2,'click',true,$3,now()-interval '5 minutes' from generate_series(1,3)`, [s.promoter.id, s.website.id, hash]);
    const reason = (type: any, websiteId: string, keyedIpHash = hash) => db.transaction((tx: any) => visitorLimitReason(tx, { type, websiteId, keyedIpHash, placementId: null, occurredAt: new Date() }));
    expect(await reason('render', s.website.id)).toBe('IP_RATE_IMP');
    expect(await reason('viewable_impression', s.website.id)).toBeNull();
    expect(await reason('click', s.website.id)).toBe('IP_RATE_CLK');
    expect(await reason('render', other.website.id)).toBeNull();
    expect(await reason('click', other.website.id)).toBeNull();
    expect(await reason('click', s.website.id, 'c'.repeat(64))).toBeNull();
  });

  test('a group sent to one advertiser is held before billing; approval bills it and it is not held again', async () => {
    const s = await site(), c = await campaign();
    await group(s, c);
    await cycle(c);
    expect(await billed(s)).toBe(0);
    const assessment = await one('select * from ads_publisher_traffic_assessments where website_id=$1', [s.website.id]);
    expect(assessment).toMatchObject({ visitor_count: 12, click_count: 10, disposition: 'quarantined', enforcement_mode: 'enforced' });
    expect(assessment.high_signals).toContain('publisher_ctr_spike');
    expect(assessment.supporting_signals).toEqual(expect.arrayContaining(['extreme_click_share', 'single_advertiser_concentration']));
    const [hold] = (await controller.listHolds()).data.filter((row: any) => row.website_id === s.website.id);
    expect(hold).toMatchObject({ event_count: 10, billed_count: 0, domain: s.website.domain });
    const score = 'select trust_score from ads_promoter_websites where id=$1';
    expect((await one(score, [s.website.id])).trust_score).toBe(70);

    await expect(controller.resolveQuarantine(hold.id, { decision: 'approved' }, { user: { sub: s.userId } })).rejects.toThrow('your own');
    await expect(controller.resolveQuarantine(hold.id, { decision: 'approved' }, { user: { sub: c.advertiserId } })).rejects.toThrow('your own');
    const approved = await controller.resolveQuarantine(hold.id, { decision: 'approved' }, { user: { sub: staff } });
    expect(approved.data).toMatchObject({ status: 'approved', resolved_by: staff });
    await cycle(c);
    expect(await billed(s)).toBe(10);
    expect((await one("select count(*)::int n from ads_click_quarantine_cohorts where website_id=$1", [s.website.id])).n).toBe(1);
    expect((await one(score, [s.website.id])).trust_score).toBe(70);
  }, 60000);

  test('rejection is final, returns reserved money and lowers trust once; staff can correct a mistake once', async () => {
    const s = await site(), c = await campaign(), ads = await group(s, c, 2);
    await cycle(c);
    const hold = (await controller.listHolds()).data.find((row: any) => row.website_id === s.website.id);
    await expect(controller.resolveQuarantine(hold.id, { decision: 'rejected' }, { user: { sub: staff } })).rejects.toThrow('at least 10');
    const decide = () => controller.resolveQuarantine(hold.id, { decision: 'rejected', note: 'Coordinated group clicks' }, { user: { sub: staff } });
    const results = await Promise.allSettled([decide(), decide()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const scores = () => one('select w.trust_score site, p.trust_score promoter from ads_promoter_websites w join ads_promoters p on p.id=w.promoter_id where w.id=$1', [s.website.id]);
    expect(await scores()).toEqual({ site: 50, promoter: 60 });
    await cycle(c); await cycle(c);
    expect(await billed(s)).toBe(0);
    const released = await one("select count(*)::int n from ads_opportunity_reservations where id=any($1) and state='RELEASED' and release_reason='FINAL_INVALID_ASSESSMENT'", [ads.map((ad) => ad.reservationId)]);
    expect(released.n).toBe(10);

    const restore = (sub: string) => controller.restoreScore(hold.id, { note: 'Support ticket: readers were real' }, { user: { sub } });
    await expect(restore(s.userId)).rejects.toThrow('your own');
    const restored = await Promise.allSettled([restore(staff), restore(staff)]);
    expect(restored.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await scores()).toEqual({ site: 70, promoter: 70 });
    await cycle(c);
    expect(await billed(s)).toBe(0);
  }, 60000);

  test('staff can find an account from a ticket and see its full audit', async () => {
    const s = await site(), c = await campaign(), server = newServer(), ip = '203.0.113.77';
    const again = [await show(s, c, ip), await show(s, c, ip)];
    await wait(350);
    for (const ad of again) await click(ad, server);
    await group(s, c, 5);
    await cycle(c);
    const hold = (await controller.listHolds()).data.find((row: any) => row.website_id === s.website.id);
    await controller.resolveQuarantine(hold.id, { decision: 'rejected', note: 'Coordinated group clicks' }, { user: { sub: staff } });
    for (const search of [s.website.domain, s.userId.slice(0, 13), s.promoter.id])
      expect((await controller.findAccounts(search)).data.map((row: any) => row.id)).toEqual([s.promoter.id]);
    expect((await controller.findAccounts('%%%')).data).toEqual([]);
    await expect(controller.findAccounts('a')).rejects.toThrow('at least 3');
    const { data } = await controller.getPublisherDetail(s.promoter.id);
    expect(data.account).toMatchObject({ email: `${s.userId}@example.test`, trust_score: 60, is_suspended: false });
    expect(data.websites).toMatchObject([{ domain: s.website.domain, trust_score: 50 }]);
    expect(data.clicksLast30Days).toEqual({ total: 12, accepted: 11, rejected: 1 });
    expect(data.rejectedByReason).toMatchObject([{ reason: 'SAME_NETWORK_CLICK', domain: s.website.domain, clicks: 1 }]);
    expect(data.cohorts).toMatchObject([{ status: 'rejected', event_count: 11, resolution_note: 'Coordinated group clicks', reviewer_email: `${staff}@example.test` }]);
    expect(data.scoreHistory.map((row: any) => [row.entity_type, row.from_state, row.to_state]).sort()).toEqual([['promoter', '70', '60'], ['website', '70', '50']]);
  }, 60000);

  test('clicks billed before the flag cannot be cleared for payout while held', async () => {
    const s = await site(), c = await campaign(), ads = await group(s, c, 4);
    process.env.ADS_TRAFFIC_QUALITY_CRON_ENABLED = 'false';
    try { await cycle(c); } finally { delete process.env.ADS_TRAFFIC_QUALITY_CRON_ENABLED; }
    expect(await billed(s)).toBe(10);
    await cycle(c);
    const operators = [await user(), await user()];
    for (const id of operators) await pool.query("insert into platform_user_role_grants(user_id,role_key,scope,state,source) values($1,'super_admin','auth_finance','active','fixture')", [id]);
    const clearance = new AdClearanceService(db);
    await pool.query("update ads_promoter_settlement_items set hold_expires_at=now()-interval '1 minute' where promoter_id=$1", [s.promoter.id]);
    const item = await one('select id from ads_promoter_settlement_items where promoter_id=$1 order by created_at limit 1', [s.promoter.id]);
    const draft = await clearance.prepare(operators[0], item.id, 'fixture');
    await expect(clearance.approve(operators[1], item.id, draft.draftId)).rejects.toThrow('held for traffic review');
    const hold = (await controller.listHolds()).data.find((row: any) => row.website_id === s.website.id);
    expect(hold).toMatchObject({ event_count: 10, billed_count: 10 });
    await controller.resolveQuarantine(hold.id, { decision: 'approved' }, { user: { sub: staff } });
    await expect(clearance.approve(operators[1], item.id, draft.draftId)).resolves.toMatchObject({ status: 'cleared' });
    expect(ads).toHaveLength(12);
  }, 60000);

  test('an ordinary busy page is reported but not held', async () => {
    const s = await site(), c = await campaign(), second = await campaign();
    const ads = [];
    for (let i = 1; i <= 100; i++) ads.push(await show(s, i % 2 ? c : second, `10.9.${i}.7`));
    const server = newServer();
    for (const ad of ads) await server.logInteraction({ impToken: ad.token, type: 'impression', clientIp: ad.ip, userAgent: UA, pageReferrerOrigin: 'https://web.whatsapp.com/private?x=1' });
    await wait(1600);
    for (const ad of ads.slice(0, 5)) await click(ad, server);
    await cycle(c, second);
    expect(await one('select disposition, high_signals, supporting_signals from ads_publisher_traffic_assessments where website_id=$1', [s.website.id]))
      .toEqual({ disposition: 'eligible', high_signals: [], supporting_signals: ['acquisition_source_concentration'] });
    expect(await billed(s)).toBe(5);
    expect((await one('select distinct initial_page_referrer_origin o from ads_interactions where website_id=$1 and initial_page_referrer_origin is not null', [s.website.id])).o).toBe('https://web.whatsapp.com');
  }, 60000);

  test('a lowered score recovers slowly and stops at the starting score', async () => {
    const s = await site();
    await pool.query('update ads_promoter_websites set trust_score=65 where id=$1', [s.website.id]);
    await pool.query("insert into ads_supply_state_history(entity_type,entity_id,dimension,from_state,to_state,created_at) values('website',$1,'trust_score','85','65',now()-interval '31 days')", [s.website.id]);
    await Promise.all([recoverTrustScores(db), recoverTrustScores(db)]);
    await recoverTrustScores(db);
    expect((await one('select trust_score from ads_promoter_websites where id=$1', [s.website.id])).trust_score).toBe(70);
    expect((await one("select count(*)::int n from ads_supply_state_history where entity_id=$1", [s.website.id])).n).toBe(2);
  });

  test('the old way of passing values really failed on this database', async () => {
    await expect((db as any).execute('SELECT id FROM ads_promoters WHERE id = $1', [randomUUID()])).rejects.toThrow();
  });
});
