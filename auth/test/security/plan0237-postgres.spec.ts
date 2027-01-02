import { randomUUID } from 'crypto';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '@crimfig/database/schema';
import { AdstationService } from '../../../api/ads-api/src/modules/adstation/adstation.service';
import { CampaignsService } from '../../../api/ads-api/src/modules/campaigns/campaigns.service';
import { CampaignWorkflow } from '../../../api/ads-api/src/modules/campaigns/campaign-workflow';
import { AuctionEngineService } from '../../../api/ads-api/src/modules/delivery/auction-engine.service';
import { DeliveryService } from '../../../api/ads-api/src/modules/delivery/delivery.service';
import { EvidenceService } from '../../../api/ads-api/src/modules/delivery/evidence.service';
import { ImpressionTokenService } from '../../../api/ads-api/src/modules/delivery/impression-token.service';
import { ModerationService } from '../../../api/ads-api/src/modules/moderation/moderation.service';
import { SubmissionReviewService } from '../../../api/ads-api/src/modules/moderation/submission-review.service';
import { earliestStart, PoliticalAdsService } from '../../../api/ads-api/src/modules/political-ads/political-ads.service';
import { AdsStaffGrants } from '../../../api/ads-api/src/modules/security/ads-staff-grants';
import { FraudRulesService } from '../../../api/ads-api/src/modules/verification/fraud-rules.service';
import { securityNoticeText } from '../../src/modules/email/security-notice-text';

const run = process.env.PLAN0237_PG_URL ? describe : describe.skip;
const browser = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0 Safari/537.36';

/** Real migrations and real services on a temporary local database with made-up accounts. */
run('PLAN-0237 publishers choose whether political ads show, on PostgreSQL', () => {
  let pool: Pool, db: any, political: PoliticalAdsService, moderation: ModerationService, reviews: SubmissionReviewService, admin: string;
  const prior = { ...process.env };
  const rows = async (query: string, params: any[] = []) => (await pool.query(query, params)).rows;
  const user = async (status = 'ACTIVE') => {
    const id = randomUUID();
    await pool.query('insert into users(id,email,status) values($1,$2,$3)', [id, `${id}@example.test`, status]);
    return id;
  };

  beforeAll(async () => {
    const url = new URL(process.env.PLAN0237_PG_URL!);
    if (url.hostname !== '127.0.0.1' || url.port !== '25494' || url.pathname !== '/plan0009_test' || url.username !== 'plan0009test') throw Error('Refusing non-disposable database');
    Object.assign(process.env, { ADS_IMPRESSION_SIGNING_KEY: 'plan0237-local-impression-secret-32-bytes', ADS_EVIDENCE_HASH_SECRET: 'plan0237-local-evidence-secret-32-bytes',
      INTERNAL_ECOSYSTEM_KEY: 'plan0237-local', BILLING_API_URL: 'http://127.0.0.1:9' });
    pool = new Pool({ connectionString: url.href, max: 10 });
    db = drizzle(pool, { schema });
    political = new PoliticalAdsService(db);
    const grants = new AdsStaffGrants(db);
    moderation = new ModerationService(db, grants);
    reviews = new SubmissionReviewService(db, moderation, grants);
    admin = await user();
    await pool.query("insert into platform_user_role_grants(user_id,role_key,scope,state,source) values($1,'ads_admin','ads','active','fixture')", [admin]);
    await pool.query("update program_feature_switches set enabled=true, is_locked_off=false where key='paid_ads'");
  }, 30000);
  afterAll(async () => { process.env = prior; await pool?.end(); });

  async function site() {
    const owner = await user(), domain = `${randomUUID()}.example.test`;
    const [promoter] = await db.insert(schema.adsPromoters).values({ userId: owner, type: 'WEBSITE', trustScore: 90 }).returning();
    const [website] = await db.insert(schema.adsPromoterWebsites).values({ promoterId: promoter.id, domain, url: `https://${domain}`, verificationToken: randomUUID(), verificationMethod: 'dns_txt',
      verificationStatus: 'verified', trustScore: 90, verificationExpiresAt: new Date(Date.now() + 86400000), policyStatus: 'approved', isActive: true }).returning();
    const slot = async (slotType = 'network') => (await db.insert(schema.adstationSlots).values({ websiteId: website.id, promoterId: promoter.id, name: 'Header', slotTagId: `cf-slot-${randomUUID()}`,
      slotType, format: 'general', lifecycleStatus: 'active', installationStatus: 'verified', isActive: true }).returning())[0];
    const adstation = new AdstationService(db);
    const delivery = new DeliveryService(db, new ImpressionTokenService(), new AuctionEngineService(), new FraudRulesService(), undefined, new EvidenceService(db, {} as any), adstation);
    const visit = (target: { slotTagId: string }) => delivery.getAdForPlacement(target.slotTagId, '203.0.113.9', browser, domain, undefined, undefined, undefined, { containerWidth: 320 }) as Promise<any>;
    /** The Ad Network ads the real query lets into the auction for this slot. */
    const candidates = async (target: { slotTagId: string }) => {
      const seen = jest.spyOn(delivery as any, 'filterEligibleCandidates').mockResolvedValue([]);
      try { await visit(target); expect(seen).toHaveBeenCalledTimes(1); return (seen.mock.calls[0][0] as any[]).map(ad => ad.creativeId); } finally { seen.mockRestore(); }
    };
    const set = (type: 'website' | 'slot', id: string, value: 'on' | 'off' | 'website', expected: 'on' | 'off' | 'website') => political.change(owner, [{ type, id, value, expected }]);
    const sponsor = async (politicalAnswer: boolean | null) => {
      const [asset] = await db.insert(schema.adsMediaAssets).values({ ownerId: owner, storageKey: randomUUID(), cdnUrl: 'https://cdn.example.test/sponsor.webp', mimeType: 'image/webp', width: 300, height: 250,
        bytes: 2000, sha256: randomUUID().replace(/-/g, '').repeat(2), status: 'ready' }).returning();
      return (await db.insert(schema.adstationDirectCampaigns).values({ promoterId: promoter.id, websiteId: website.id, slotId: null, clientName: 'Sponsor', campaignTitle: 'Sponsor ad',
        destinationUrl: 'https://sponsor.example.test', mediaAssetId: asset.id, imageUrl: asset.cdnUrl, status: 'active', politicalAnswer }).returning())[0];
    };
    return { owner, promoter, website, slot, adstation, visit, candidates, set, sponsor };
  }
  /** An approved campaign that is running, with one ad for each label. */
  async function running(labels: (string | null)[]) {
    const owner = await user(), submissionId = randomUUID();
    const [campaign] = await db.insert(schema.adsCampaigns).values({ advertiserId: owner, title: 'Fixture', budgetUsdCents: 1000, remainingBudgetUsdCents: 1000, pricingVersion: 2, status: 'active',
      moderationStatus: 'approved', contentRevision: 1, approvedRevision: 1, currentSubmissionId: submissionId, approvedSubmissionId: submissionId }).returning();
    const [stack] = await db.insert(schema.adsCreativeStacks).values({ campaignId: campaign.id, name: 'Group', position: 1, reviewStatus: 'approved' }).returning();
    const ads = await db.insert(schema.adsCreatives).values(labels.map(politicalLabel => ({ campaignId: campaign.id, adStackId: stack.id, adType: 'image', adFormat: 'banner', headline: 'Ad',
      destinationUrl: 'https://ad.example.test/', imageUrl: 'https://cdn.example.test/ad.webp', status: 'active', reviewStatus: 'approved', politicalLabel }))).returning();
    await db.insert(schema.adsCampaignSubmissions).values({ id: submissionId, campaignId: campaign.id, actorId: owner, requestId: randomUUID(), contentRevision: 1, fingerprint: 'x',
      snapshot: { campaign, stacks: [stack], creatives: ads, targets: [] }, snapshotHash: 'x', state: 'submitted', submittedAt: new Date() });
    return { owner, campaign, stack, ids: ads.map((ad: any) => ad.id) as string[] };
  }
  const among = (shown: string[], ids: string[]) => ids.map(id => shown.includes(id));
  const label = (id: string, value: 'political' | 'not_political', expected: 'political' | 'not_political' | null = null) => moderation.labelAd(id, admin, { label: value, expected, requestId: randomUUID() });

  test('every mix of website and slot settings gives the right Ad Network ads from the next request', async () => {
    const s = await site(), slot = await s.slot(), other = await s.slot();
    const { ids } = await running(['not_political', null, 'political']);
    const on = [true, true, false], off = [true, false, false];
    expect(among(await s.candidates(slot), ids)).toEqual(on);
    await s.set('website', s.website.id, 'off', 'on');
    expect(among(await s.candidates(slot), ids)).toEqual(off);
    await s.set('slot', slot.id, 'on', 'website');
    expect(among(await s.candidates(slot), ids)).toEqual(on);
    expect(among(await s.candidates(other), ids)).toEqual(off);
    await s.set('website', s.website.id, 'on', 'off');
    await s.set('slot', slot.id, 'off', 'on');
    expect(among(await s.candidates(slot), ids)).toEqual(off);
    await s.set('slot', slot.id, 'website', 'off');
    const view = await political.overview(s.owner);
    expect(view.websites[0].slots.find(item => item.id === slot.id)).toMatchObject({ value: 'website', shows: true });
    expect(among(await s.candidates(slot), ids)).toEqual(on);
  }, 30000);

  test('sponsor ads follow the publisher\'s own answer', async () => {
    const s = await site(), slot = await s.slot('hybrid'), deal = await s.sponsor(null);
    const shown = async () => ((await s.visit(slot))?.impToken ?? '').startsWith('direct_');
    expect(await shown()).toBe(true);
    await s.set('website', s.website.id, 'off', 'on');
    expect(await shown()).toBe(false);
    expect((await political.overview(s.owner)).sponsorAds.map(ad => ad.id)).toEqual([deal.id]);
    await political.answerSponsorAd(s.owner, deal.id, false);
    expect(await shown()).toBe(true);
    await political.answerSponsorAd(s.owner, deal.id, true);
    await s.set('website', s.website.id, 'on', 'off');
    expect(await shown()).toBe(false);
    await expect(political.answerSponsorAd(await user(), deal.id, false)).rejects.toThrow(/not found/);
  }, 30000);

  test('a political sponsor ad cannot go live, and a changed one loses its answer', async () => {
    const s = await site(); await s.slot('hybrid');
    const deal = await s.sponsor(false);
    await s.adstation.acceptDirectTerms(s.promoter.id, (await s.adstation.directTerms(s.promoter.id)).version);
    const dto = { websiteId: s.website.id, clientName: 'Sponsor', campaignTitle: 'Sponsor ad', destinationUrl: 'https://sponsor.example.test', mediaAssetId: deal.mediaAssetId! };
    await expect(s.adstation.createDirectCampaign(s.promoter.id, { ...dto, politicalAnswer: true })).rejects.toThrow(/not open yet/);
    expect(await s.adstation.updateDirectCampaign(s.promoter.id, deal.id, { ...dto, campaignTitle: 'New title' })).toMatchObject({ politicalAnswer: false });
    expect(await s.adstation.updateDirectCampaign(s.promoter.id, deal.id, { ...dto, headline: 'Vote' })).toMatchObject({ politicalAnswer: null });
  });

  test('only the owner changes a switch, a group of changes saves together, and each change is recorded', async () => {
    const s = await site(), slot = await s.slot(), stranger = await site();
    await expect(stranger.set('website', s.website.id, 'off', 'on')).rejects.toThrow(/not found/);
    await expect(political.change(s.owner, [{ type: 'website', id: s.website.id, value: 'off', expected: 'on' }, { type: 'slot', id: slot.id, value: 'website', expected: 'on' }])).resolves.toBeTruthy();
    await expect(political.change(s.owner, [{ type: 'website', id: s.website.id, value: 'on', expected: 'off' }, { type: 'slot', id: slot.id, value: 'off', expected: 'on' }])).rejects.toThrow(/somewhere else/);
    expect((await political.overview(s.owner)).websites[0]).toMatchObject({ value: 'off', slots: [{ value: 'website', shows: false }] });
    const both = await Promise.allSettled([s.set('slot', slot.id, 'on', 'website'), s.set('slot', slot.id, 'off', 'website')]);
    expect(both.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(await rows("select from_state, to_state, actor_id from ads_supply_state_history where entity_id=$1 and dimension='political_ads'", [s.website.id])).toEqual([{ from_state: 'on', to_state: 'off', actor_id: s.owner }]);
    expect(await rows("select 1 from ads_supply_state_history where entity_id=$1 and dimension='political_ads'", [slot.id])).toHaveLength(1);
  });

  test('a report stops the ad on that publisher\'s sites only, until staff label it', async () => {
    const s = await site(), slot = await s.slot(), other = await site(), otherSlot = await other.slot();
    const { ids: [ad] } = await running([null]);
    await expect(political.report(s.owner, ad)).rejects.toThrow(/has not shown/);
    await db.insert(schema.adsServes).values({ promoterId: s.promoter.id, websiteId: s.website.id, slotId: slot.id, slotHandle: slot.slotTagId, campaignId: (await rows('select campaign_id from ads_creatives where id=$1', [ad]))[0].campaign_id, creativeId: ad, inventoryClass: 'network', billingPriceNanos: 0n, financialEligibility: 'invalid' });
    expect(await political.recentAds(s.owner)).toEqual([expect.objectContaining({ id: ad, reported: false })]);
    await political.report(s.owner, ad); await political.report(s.owner, ad);
    expect(await political.recentAds(s.owner)).toEqual([expect.objectContaining({ id: ad, reported: true })]);
    expect([await s.candidates(slot), await other.candidates(otherSlot)].map(shown => shown.includes(ad))).toEqual([false, true]);
    expect((await moderation.politicalAds()).items[0]).toMatchObject({ id: ad, reports: 1 });
    await label(ad, 'not_political');
    expect((await s.candidates(slot)).includes(ad)).toBe(true);
    await expect(political.report(s.owner, ad)).rejects.toThrow(/not political/);
    await label(ad, 'political', 'not_political');
    expect([await s.candidates(slot), await other.candidates(otherSlot)].map(shown => shown.includes(ad))).toEqual([false, false]);
  }, 30000);

  test('labelling keeps the approval, is recorded, and refuses owners, strangers and stale screens', async () => {
    const f = await running([null]), before = (await rows('select * from ads_campaigns where id=$1', [f.campaign.id]))[0];
    await expect(moderation.labelAd(f.ids[0], f.owner, { label: 'not_political', expected: null, requestId: randomUUID() })).rejects.toThrow();
    await expect(moderation.labelAd(f.ids[0], await user(), { label: 'not_political', expected: null, requestId: randomUUID() })).rejects.toThrow(/role cannot/);
    await label(f.ids[0], 'not_political');
    await expect(label(f.ids[0], 'political', null)).rejects.toThrow(/Someone else/);
    expect((await rows('select * from ads_campaigns where id=$1', [f.campaign.id]))[0]).toEqual(before);
    expect(await rows('select action, actor_id from ads_campaign_changes where campaign_id=$1', [f.campaign.id])).toEqual([{ action: 'label_not_political', actor_id: admin }]);
  });

  test('new wording on a running ad clears its label, and a size change does not', async () => {
    const f = await running(['not_political', 'not_political']), campaigns = new CampaignsService(db, {} as any, {} as any, {} as any);
    const edit = async (id: string, change: object) => { const [c] = await rows('select content_revision, updated_at from ads_campaigns where id=$1', [f.campaign.id]);
      return campaigns.updateLiveCreativeContent(f.campaign.id, id, f.owner, { requestId: randomUUID(), expectedRevision: c.content_revision, expectedUpdatedAt: c.updated_at.toISOString(), ...change }); };
    expect(await edit(f.ids[0], { headline: 'Vote now' })).toMatchObject({ politicalLabel: null });
    expect(await edit(f.ids[1], { headline: 'Ad' })).toMatchObject({ politicalLabel: 'not_political' });
  });

  test('bonus ads obey the switch too', async () => {
    await pool.query("update ads_campaigns set status='paused' where status='active'");
    await pool.query("update program_feature_switches set enabled=true, is_locked_off=false where key='bonus_ad_delivery'");
    await pool.query('insert into advertiser_promo_budget (total_allocated_cents, remaining_promo_budget_cents, updated_at) values (100000, 100000, now() + interval \'1 minute\')');
    const s = await site(), slot = await s.slot(), f = await running([null]);
    await pool.query('update ads_campaigns set is_bonus_delivery=true, bonus_reserved_cents=1000 where id=$1', [f.campaign.id]);
    const times = async () => (await rows('select count(*)::int as n from ads_serves where slot_id=$1 and creative_id=$2', [slot.id, f.ids[0]]))[0].n as number;
    const given = async () => { const before = await times(); await s.visit(slot); return await times() > before; };
    await s.set('website', s.website.id, 'off', 'on');
    expect(await given()).toBe(false);
    await label(f.ids[0], 'not_political');
    expect(await given()).toBe(true);
    await label(f.ids[0], 'political', 'not_political');
    await s.set('website', s.website.id, 'on', 'off');
    expect(await given()).toBe(false);
    await pool.query("update ads_campaigns set status='paused' where id=$1", [f.campaign.id]);
  }, 30000);

  test('staff cannot approve an ad labelled political, and the review shows the answer', async () => {
    const f = await running([null, null]);
    await pool.query("update ads_campaigns set status='under_review', moderation_status='pending_primary_review', approved_submission_id=null, approved_revision=null where id=$1", [f.campaign.id]);
    await pool.query("update ads_creatives set review_status='pending' where campaign_id=$1", [f.campaign.id]);
    await pool.query("update ads_creative_stacks set review_status='pending' where campaign_id=$1", [f.campaign.id]);
    await label(f.ids[0], 'political');
    const detail = await reviews.detail(f.campaign.currentSubmissionId, admin);
    expect(detail.ads.find(ad => ad.id === f.ids[0])).toMatchObject({ politicalLabel: 'political', politicalAnswer: null });
    const body = { requestId: randomUUID(), expectedRevision: 1, submissionId: f.campaign.currentSubmissionId, approvedAdIds: f.ids, rejectedAds: [] };
    await expect(reviews.review(f.campaign.id, admin, body)).rejects.toThrow(/not open yet/);
    expect(await rows("select 1 from ads_creatives where campaign_id=$1 and review_status='pending'", [f.campaign.id])).toHaveLength(2);
    await label(f.ids[0], 'not_political', 'political');
    expect(await reviews.review(f.campaign.id, admin, { ...body, requestId: randomUUID() })).toMatchObject({ outcome: 'finished' });
  });

  test('campaigns saved before this change keep the same snapshot', async () => {
    const f = await running([null]);
    const snapshot: any = await db.transaction((tx: any) => new CampaignWorkflow(db).snapshot(tx, f.campaign));
    expect(Object.keys(snapshot.creatives[0]).filter(key => key.startsWith('political'))).toEqual([]);
  });

  test('the notice reaches every publisher once, needs three full days, and then the question must be answered', async () => {
    const told = await site(), closedAccount = await site(), deal = await told.sponsor(null); await told.slot('hybrid');
    await pool.query("update users set status='SUSPENDED' where id=$1", [closedAccount.owner]);
    const status = await political.noticeStatus();
    expect(status).toMatchObject({ told: 0, emailsSent: 0, startsOn: null, earliest: earliestStart() });
    expect(earliestStart(new Date('2027-01-07T12:00:00Z'))).toBe('2027-01-11');
    expect(earliestStart(new Date('2027-01-07T23:30:00Z'))).toBe('2027-01-12');
    await told.adstation.acceptDirectTerms(told.promoter.id, (await told.adstation.directTerms(told.promoter.id)).version);
    const dto = { websiteId: told.website.id, clientName: 'Sponsor', campaignTitle: 'Sponsor ad', destinationUrl: 'https://sponsor.example.test', mediaAssetId: deal.mediaAssetId! };
    await expect(told.adstation.createDirectCampaign(told.promoter.id, dto)).resolves.toBeTruthy();
    const day = (n: number) => new Date(Date.now() + 3600000 + n * 86400000).toISOString().slice(0, 10);
    await expect(political.sendNotice(day(3))).rejects.toThrow(/3 full days/);
    const [first, second] = await Promise.all([political.sendNotice(day(5)), political.sendNotice(day(5))]);
    expect([first.told, second.told].sort((a, b) => a - b)).toEqual([0, status.waiting]);
    await expect(political.sendNotice(day(6))).rejects.toThrow(/already told/);
    expect(await rows("select kind, detail from security_email_outbox where user_id=$1", [told.owner])).toEqual([{ kind: 'political_ads_notice', detail: { startsOn: day(5) } }]);
    expect(await rows("select 1 from political_ads_notices where user_id=$1", [closedAccount.owner])).toHaveLength(0);
    expect((await political.overview(told.owner)).notice).toEqual({ startsOn: day(5), open: true });
    await political.closeNotice(told.owner);
    expect((await political.overview(told.owner)).notice).toEqual({ startsOn: day(5), open: false });
    await expect(told.adstation.createDirectCampaign(told.promoter.id, dto)).rejects.toThrow(/whether each ad is political/);
    await expect(told.adstation.createDirectCampaign(told.promoter.id, { ...dto, politicalAnswer: false })).resolves.toMatchObject({ politicalAnswer: false });
    expect(securityNoticeText('political_ads_notice', { startsOn: '2027-01-17' })).toMatchObject({ body: expect.stringContaining('From 17 January 2027, ads about elections'), link: { path: '/publisher/websites/political-ads' } });
  });
});
