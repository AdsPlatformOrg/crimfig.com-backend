import { randomUUID } from 'crypto';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from '@crimfig/database/schema';
import { CampaignsService } from '../../../api/ads-api/src/modules/campaigns/campaigns.service';
import { securityNoticeText } from '../../src/modules/email/security-notice-text';
import { ModerationService } from '../../../api/ads-api/src/modules/moderation/moderation.service';
import { CategoryChangesService } from '../../../api/ads-api/src/modules/moderation/category-changes.service';
import { AdSettlementService } from '../../../api/billing-api/src/modules/ecosystem/ad-settlement.service';
import { CampaignEscrowService } from '../../../api/billing-api/src/modules/ecosystem/campaign-escrow.service';

const run = process.env.PLAN0198_PG_URL ? describe : describe.skip;

/** Real migrations and real services. Only the staff role lookup is replaced. */
run('PLAN-0198 live ad replacements on PostgreSQL', () => {
  let pool: Pool, db: any, campaigns: CampaignsService, moderation: ModerationService, settlement: AdSettlementService, categories: CategoryChangesService;
  let reviewer: string, manager: string;

  beforeAll(async () => {
    const url = new URL(process.env.PLAN0198_PG_URL!);
    if (url.hostname !== '127.0.0.1' || url.port !== '25455' || url.pathname !== '/plan0009_test' || url.username !== 'plan0009test') throw Error('Refusing non-disposable database');
    pool = new Pool({ connectionString: url.href, max: 12 });
    db = drizzle(pool, { schema });
    reviewer = await user();
    manager = await user();
    const roles: Record<string, string[]> = { [reviewer]: ['ads_reviewer'], [manager]: ['ads_manager'] };
    campaigns = new CampaignsService(db, {} as any, { getPlacesByIds: async () => [] } as any);
    moderation = new ModerationService(db, { rolesFor: async (id: string) => roles[id] ?? [] } as any);
    categories = new CategoryChangesService(db, { rolesFor: async (id: string) => roles[id] ?? [] } as any);
    settlement = new AdSettlementService(db);
  }, 30000);
  afterAll(async () => { await pool?.end(); });

  async function user() {
    const id = randomUUID();
    await pool.query("insert into users(id,email,status) values($1,$2,'ACTIVE')", [id, `${id}@example.test`]);
    return id;
  }
  async function image(ownerId: string) {
    const key = randomUUID();
    const [asset] = await db.insert(schema.adsMediaAssets).values({ ownerId, storageKey: key, cdnUrl: `https://cdn.example.test/${key}.png`,
      fileName: 'ad.png', mimeType: 'image/png', bytes: 1000, sha256: 'a'.repeat(64), width: 300, height: 250, status: 'ready' }).returning();
    return asset;
  }
  async function fixture() {
    const owner = await user(), submissionId = randomUUID();
    await db.insert(schema.billingWallets).values({ userId: owner, balanceUsdCents: 5000 });
    const [campaign] = await db.insert(schema.adsCampaigns).values({ advertiserId: owner, title: 'Fixture', budgetUsdCents: 1000, remainingBudgetUsdCents: 1000,
      status: 'paused', moderationStatus: 'approved', pricingVersion: 2, pricingModel: 'cpc', contentRevision: 1, approvedRevision: 1,
      currentSubmissionId: submissionId, approvedSubmissionId: submissionId }).returning();
    await db.insert(schema.adsCampaignSubmissions).values({ id: submissionId, campaignId: campaign.id, actorId: owner, requestId: randomUUID(), contentRevision: 1,
      fingerprint: 'x', snapshot: {}, snapshotHash: 'x', state: 'submitted', submittedAt: new Date() });
    await new CampaignEscrowService(db).change(owner, campaign.id, 'reserve', undefined, 'active');
    const stacks = await db.insert(schema.adsCreativeStacks).values([1, 2].map(position => ({ campaignId: campaign.id, name: `Stack ${position}`, position, reviewStatus: 'approved' }))).returning();
    const ad = async () => {
      const asset = await image(owner);
      const [row] = await db.insert(schema.adsCreatives).values({ campaignId: campaign.id, adStackId: stacks[0].id, adType: 'image', adFormat: 'card', sizePolicy: 'legacy',
        mediaAssetId: asset.id, imageUrl: asset.cdnUrl, destinationUrl: 'https://old.example.test/', status: 'active', reviewStatus: 'approved' }).returning();
      return row;
    };
    const old = await ad(), other = await ad();
    const control = async () => {
      const [row] = await db.select().from(schema.adsCampaigns).where(eq(schema.adsCampaigns.id, campaign.id));
      return { requestId: randomUUID(), expectedRevision: row.contentRevision, expectedUpdatedAt: row.updatedAt.toISOString() };
    };
    const replace = async (id = old.id, extra: any = {}) => campaigns.replaceLiveCreative(campaign.id, id, owner,
      { ...await control(), adType: 'image', adFormat: 'card', mediaAssetId: (await image(owner)).id, destinationUrl: 'https://new.example.test/', ...extra });
    const setStatus = async (id: string, status: string, adStackId?: string) => campaigns.updateLiveCreativeStatus(campaign.id, id, owner, { ...await control(), status, ...(adStackId ? { adStackId } : {}) });
    const decide = async (id: string, stage: 'primary' | 'manager', decision: 'approved' | 'rejected') => {
      const { rows: [scope] } = await pool.query("select id from ads_campaign_submissions where campaign_id=$1 and snapshot->'scope'->'creativeIds' ? $2", [campaign.id, id]);
      const params: any = { requestId: randomUUID(), expectedRevision: 1, submissionId: scope.id, decision, reviewerId: stage === 'primary' ? reviewer : manager, ...(decision === 'rejected' ? { reasonCode: 'LOW_QUALITY' } : {}) };
      return stage === 'primary' ? moderation.reviewCreativePrimary(id, params) : moderation.reviewCreativeManager(id, params);
    };
    const get = async (id: string) => (await db.select().from(schema.adsCreatives).where(eq(schema.adsCreatives.id, id)))[0];
    /** The same filter delivery uses to choose ads. */
    const running = async () => (await pool.query("select id from ads_creatives where campaign_id=$1 and status='active' and review_status='approved'", [campaign.id])).rows.map(row => row.id).sort();
    return { owner, campaign, stacks, old, other, control, replace, setStatus, decide, get, running };
  }

  test('refuses another owner, another stack and an archived ad, and changes nothing', async () => {
    const f = await fixture(), stranger = await user();
    await expect(campaigns.replaceLiveCreative(f.campaign.id, f.old.id, stranger, { ...await f.control(), adType: 'image' })).rejects.toThrow('not found');
    await expect(f.replace(f.old.id, { adStackId: f.stacks[1].id })).rejects.toThrow('same ad group');
    await f.setStatus(f.other.id, 'archived');
    await expect(f.replace(f.other.id)).rejects.toThrow('current ad group');
    expect(await f.running()).toEqual([f.old.id]);
    expect((await pool.query('select count(*)::int n from ads_creatives where campaign_id=$1', [f.campaign.id])).rows[0].n).toBe(2);
  });

  test('the old ad runs until approval, then exactly one version runs', async () => {
    const f = await fixture(), both = [f.old.id, f.other.id].sort();
    const next = await f.replace();
    expect(await f.running()).toEqual(both);
    await f.decide(next.id, 'primary', 'approved');
    expect(await f.running()).toEqual(both);
    await f.decide(next.id, 'manager', 'approved');
    expect(await f.running()).toEqual([next.id, f.other.id].sort());
    expect(await f.get(f.old.id)).toMatchObject({ status: 'archived', supersededAt: expect.any(Date) });
    expect((await f.get(next.id)).replacesCreativeId).toBeNull();
  });

  test.each(['primary', 'manager'] as const)('a rejection at the %s review leaves the old ad running, and it can be withdrawn', async (stage) => {
    const f = await fixture(), next = await f.replace();
    if (stage === 'manager') await f.decide(next.id, 'primary', 'approved');
    await f.decide(next.id, stage, 'rejected');
    expect(await f.running()).toEqual([f.old.id, f.other.id].sort());
    await expect(f.setStatus(next.id, 'active')).rejects.toThrow('approved creative');
    await f.setStatus(next.id, 'archived');
    expect((await f.get(next.id)).status).toBe('archived');
    expect(await f.running()).toEqual([f.old.id, f.other.id].sort());
  });

  test('a new ad on a running campaign emails everyone who can review once, then the advertiser once', async () => {
    const [admin, chief, support, left, ended] = [await user(), await user(), await user(), await user(), await user()];
    const grant = (id: string, role: string, scope = 'ads') => pool.query("insert into platform_user_role_grants(user_id,role_key,scope,state,source) values($1,$2,$3,'active','fixture')", [id, role, scope]);
    // One person with two roles still gets one email.
    for (const [id, role] of [[admin, 'ads_admin'], [admin, 'ads_reviewer'], [chief, 'super_admin'], [reviewer, 'ads_reviewer'], [manager, 'ads_manager'], [support, 'ads_support'], [left, 'ads_admin'], [ended, 'ads_admin']]) await grant(id, role);
    await pool.query("update users set status='SUSPENDED' where id=$1", [left]);
    await pool.query("update platform_user_role_grants set expires_at=now()-interval '1 minute', valid_from=now()-interval '1 day' where user_id=$1", [ended]);
    const f = await fixture(), next = await f.replace();
    const emails = async () => (await pool.query("select kind,user_id,detail from security_email_outbox where detail->>'campaignId'=$1 order by created_at", [f.campaign.id])).rows;
    const asked = await emails();
    expect(asked.map(row => row.user_id).sort()).toEqual([admin, chief, reviewer, manager].sort());
    expect(asked.every(row => row.kind === 'review_requested' && row.detail.newAds === 1 && row.detail.title === 'Fixture')).toBe(true);
    expect(securityNoticeText('review_requested', asked[0].detail)).toMatchObject({ subject: 'A new ad is waiting for review', link: { path: `/admin/moderation?submission=${asked[0].detail.submissionId}` } });
    await f.decide(next.id, 'primary', 'approved');
    expect(await emails()).toHaveLength(4);
    await f.decide(next.id, 'manager', 'approved');
    const result = (await emails()).filter(row => row.user_id === f.owner);
    expect(result).toEqual([{ kind: 'new_ads_reviewed', user_id: f.owner, detail: { campaignId: f.campaign.id, title: 'Fixture', approvedAds: 1, rejectedAds: 0 } }]);
    expect(securityNoticeText('new_ads_reviewed', result[0].detail).subject).toBe('Your new ad was approved');
    const refused = await f.replace(f.other.id);
    await f.decide(refused.id, 'primary', 'rejected');
    const last = (await emails()).filter(row => row.user_id === f.owner).pop()!;
    expect(last.detail).toMatchObject({ approvedAds: 0, rejectedAds: 1 });
    expect(securityNoticeText('new_ads_reviewed', last.detail)).toMatchObject({ subject: 'Your new ad was not approved', body: expect.stringContaining('Open the campaign to see why.') });
  });

  test('a newer replacement takes the place of the waiting one, and a repeated request changes nothing', async () => {
    const f = await fixture(), first = await f.replace(), second = await f.replace();
    const third = await f.replace(second.id);
    expect((await f.get(first.id)).status).toBe('archived');
    expect((await f.get(second.id)).status).toBe('archived');
    expect((await f.get(third.id)).replacesCreativeId).toBe(f.old.id);
    await expect(f.decide(second.id, 'primary', 'approved')).rejects.toThrow('not found');
    const body = { ...await f.control(), adType: 'image', adFormat: 'card', mediaAssetId: (await image(f.owner)).id, destinationUrl: 'https://again.example.test/' };
    const a = await campaigns.replaceLiveCreative(f.campaign.id, f.old.id, f.owner, body);
    const b = await campaigns.replaceLiveCreative(f.campaign.id, f.old.id, f.owner, body);
    expect(b.id).toBe(a.id);
    expect((await pool.query("select count(*)::int n from ads_creatives where replaces_creative_id=$1 and status<>'archived'", [f.old.id])).rows[0].n).toBe(1);
  });

  test('a paused or moved ad keeps its state after approval, and archiving it drops the replacement', async () => {
    const f = await fixture(), next = await f.replace();
    await f.setStatus(f.old.id, 'paused', f.stacks[1].id);
    await f.decide(next.id, 'primary', 'approved');
    await f.decide(next.id, 'manager', 'approved');
    expect(await f.get(next.id)).toMatchObject({ status: 'paused', adStackId: f.stacks[1].id, reviewStatus: 'approved' });
    expect(await f.running()).toEqual([f.other.id]);
    const waiting = await f.replace(f.other.id);
    await f.setStatus(f.other.id, 'archived');
    expect((await f.get(waiting.id)).status).toBe('archived');
    await expect(f.decide(waiting.id, 'primary', 'approved')).rejects.toThrow('not found');
  });

  test('approval and a pause at the same moment never leave two versions running or restart the ad', async () => {
    for (let round = 0; round < 8; round++) {
      const f = await fixture(), next = await f.replace();
      await f.decide(next.id, 'primary', 'approved');
      const [pause] = await Promise.allSettled([f.setStatus(f.old.id, 'paused'), f.decide(next.id, 'manager', 'approved')]);
      const versions = (await f.running()).filter(id => id !== f.other.id);
      if (pause.status === 'fulfilled') expect(versions).toEqual([]); // paused first, so the new version starts paused
      else expect(versions).toEqual([next.id]); // approved first, so the old ad can no longer be paused
    }
  }, 60000);

  test('restarting the full review leaves one version of the ad', async () => {
    const f = await fixture(), next = await f.replace();
    await campaigns.beginEdit(f.campaign.id, f.owner, { ...await f.control(), submissionId: f.campaign.currentSubmissionId });
    expect((await f.get(next.id)).status).toBe('archived');
    expect(await f.get(f.old.id)).toMatchObject({ status: 'active', reviewStatus: 'pending' });
  });

  test('a click from before the switch is paid once, fixed placements follow the new version, and a charge does not block a live save', async () => {
    const f = await fixture(), publisher = await user();
    const [promoter] = await db.insert(schema.adsPromoters).values({ userId: publisher, type: 'INDIVIDUAL' }).returning();
    const [placement] = await db.insert(schema.adsPlacements).values({ campaignId: f.campaign.id, creativeId: f.old.id, promoterId: promoter.id, placementToken: randomUUID() }).returning();
    const click = async (creativeId: string) => {
      const [serve] = await db.insert(schema.adsServes).values({ campaignId: f.campaign.id, creativeId, promoterId: promoter.id, placementId: placement.id,
        slotHandle: 'fixture', pricingModel: 'cpc', pricingVersion: 2, billingPriceNanos: 100_000_000n }).returning();
      await db.insert(schema.adsInteractions).values({ placementId: placement.id, promoterId: promoter.id, serveId: serve.id, type: 'click', verificationVersion: 2, isValid: true });
      await pool.query('select pg_sleep(0.01)');
    };
    await click(f.old.id);
    const next = await f.replace();
    await f.decide(next.id, 'primary', 'approved');
    await f.decide(next.id, 'manager', 'approved');
    expect((await pool.query('select creative_id from ads_placements where id=$1', [placement.id])).rows[0].creative_id).toBe(next.id);
    await click(next.id);
    await click(f.old.id); // served after the switch, so it is not paid
    const openedBeforeCharge = await f.control();
    const request = randomUUID();
    const first = await settlement.settle(f.campaign.id, request, new Date());
    expect(first.billedUsdCents).toBe(20);
    expect((await settlement.settle(f.campaign.id, randomUUID(), new Date())).billedUsdCents).toBe(0);
    await campaigns.saveCampaign(f.campaign.id, f.owner, { ...openedBeforeCharge, title: 'Renamed while charging' }, true);
    // A real edit still protects the other tab.
    await expect(campaigns.saveCampaign(f.campaign.id, f.owner, { ...openedBeforeCharge, requestId: randomUUID(), title: 'Stale tab' }, true)).rejects.toThrow('changed');
    const details = await campaigns.getCampaignDetails(f.campaign.id, f.owner);
    expect(details).toMatchObject({ title: 'Renamed while charging', budgetReserved: true, remainingBudgetUsdCents: 980 });
  });

  test('a manually archived ad is still not paid', async () => {
    const f = await fixture(), publisher = await user();
    const [promoter] = await db.insert(schema.adsPromoters).values({ userId: publisher, type: 'INDIVIDUAL' }).returning();
    const [placement] = await db.insert(schema.adsPlacements).values({ campaignId: f.campaign.id, creativeId: f.old.id, promoterId: promoter.id, placementToken: randomUUID() }).returning();
    const [serve] = await db.insert(schema.adsServes).values({ campaignId: f.campaign.id, creativeId: f.old.id, promoterId: promoter.id, placementId: placement.id,
      slotHandle: 'fixture', pricingModel: 'cpc', pricingVersion: 2, billingPriceNanos: 100_000_000n }).returning();
    await db.insert(schema.adsInteractions).values({ placementId: placement.id, promoterId: promoter.id, serveId: serve.id, type: 'click', verificationVersion: 2, isValid: true });
    await f.setStatus(f.old.id, 'archived');
    await pool.query('select pg_sleep(0.01)');
    expect((await settlement.settle(f.campaign.id, randomUUID(), new Date())).billedUsdCents).toBe(0);
  });

  const content = async (f: any, input: any, id = f.old.id, owner = f.owner) =>
    campaigns.updateLiveCreativeContent(f.campaign.id, id, owner, { ...await f.control(), ...input });
  const stop = (id: string, actor = manager, extra: any = {}) =>
    moderation.stopApprovedAd(id, actor, { expectedRevision: 1, requestId: randomUUID(), reasonCode: 'MISLEADING', ...extra });

  test('wording goes live at once without a review, and staff see what it said before', async () => {
    const f = await fixture(), both = [f.old.id, f.other.id].sort();
    await content(f, { headline: ' First ', ctaText: 'Shop now' });
    expect(await f.get(f.old.id)).toMatchObject({ headline: 'First', ctaText: 'Shop now', reviewStatus: 'approved', status: 'active', destinationUrl: 'https://old.example.test/' });
    await content(f, { headline: 'Second', ctaText: '' });
    await content(f, { sizePolicy: 'dynamic' });
    expect(await f.get(f.old.id)).toMatchObject({ headline: 'Second', ctaText: null, sizePolicy: 'dynamic' });
    expect(await f.running()).toEqual(both);
    expect((await pool.query('select count(*)::int n from ads_campaign_submissions where campaign_id=$1', [f.campaign.id])).rows[0].n).toBe(1);
    const staff = await moderation.approvedAds(f.campaign.id);
    expect(staff.ads.find(ad => ad.id === f.old.id)).toMatchObject({ headline: 'Second', lastWordingChange: { headline: 'First', ctaText: 'Shop now' } });
    expect(staff.ads.find(ad => ad.id === f.other.id)!.lastWordingChange).toBeNull();
  });

  test('live wording refuses links, images, wrong sizes, other owners and unapproved ads, and a repeat changes nothing', async () => {
    const f = await fixture(), stranger = await user(), before = await f.get(f.old.id);
    for (const input of [{ destinationUrl: 'https://bad.example.test/' }, { headline: 'x', mediaAssetId: randomUUID() }, {}])
      await expect(content(f, input)).rejects.toThrow('without a review');
    await expect(content(f, { sizePolicy: 'selected', allowedPresetIds: ['728x90'] })).rejects.toThrow();
    await expect(content(f, { headline: 'x' }, f.old.id, stranger)).rejects.toThrow('not found');
    const waiting = await f.replace();
    await expect(content(f, { headline: 'x' }, waiting.id)).rejects.toThrow('approved ad');
    expect(await f.get(f.old.id)).toEqual(before);
    const body = { ...await f.control(), headline: 'Once' };
    const first = await campaigns.updateLiveCreativeContent(f.campaign.id, f.old.id, f.owner, body);
    const again = await campaigns.updateLiveCreativeContent(f.campaign.id, f.old.id, f.owner, body);
    expect(again.updatedAt).toEqual(JSON.parse(JSON.stringify(first.updatedAt)));
    expect((await pool.query("select count(*)::int n from ads_campaign_changes where campaign_id=$1 and action='live_creative_content'", [f.campaign.id])).rows[0].n).toBe(1);
  });

  test('a new stack needs no review, but an ad added to it does', async () => {
    const f = await fixture();
    const stack = await campaigns.createStack(f.campaign.id, f.owner, 'Sale', await f.control(), true);
    expect(stack.reviewStatus).toBe('approved');
    expect((await pool.query('select count(*)::int n from ads_campaign_submissions where campaign_id=$1', [f.campaign.id])).rows[0].n).toBe(1);
    const asset = await image(f.owner);
    const added = await campaigns.addCreative(f.campaign.id, f.owner, { adStackId: stack.id, adType: 'image', adFormat: 'card', mediaAssetId: asset.id, destinationUrl: 'https://sale.example.test/' } as any, await f.control(), true);
    expect(await f.running()).not.toContain(added.id);
    await f.decide(added.id, 'primary', 'approved');
    await f.decide(added.id, 'manager', 'approved');
    expect(await f.running()).toContain(added.id);
    await f.setStatus(added.id, 'paused');
    await f.setStatus(f.other.id, 'active', stack.id);
    expect(await f.get(f.other.id)).toMatchObject({ adStackId: stack.id });
  });

  test('an ad in a stack that was still waiting for its old review can be paused', async () => {
    const f = await fixture();
    await pool.query("update ads_creative_stacks set review_status='pending' where campaign_id=$1", [f.campaign.id]);
    await f.setStatus(f.old.id, 'paused');
    expect(await f.running()).toEqual([f.other.id]);
    await expect(f.setStatus(f.old.id, 'active', f.stacks[1].id)).rejects.toThrow('approved active ad group');
  });

  test('staff can stop an approved ad, and only a reviewed replacement brings it back', async () => {
    const f = await fixture(), waiting = await f.replace(), stranger = await user();
    await expect(stop(f.old.id, stranger)).rejects.toThrow('staff role');
    await expect(stop(f.old.id, manager, { reasonCode: 'NOPE' })).rejects.toThrow('listed reason');
    const requestId = randomUUID();
    await stop(f.old.id, manager, { requestId });
    await stop(f.old.id, manager, { requestId });
    expect((await pool.query("select count(*)::int n from ads_moderation_decisions where target_id=$1 and stage='stopped'", [f.old.id])).rows[0].n).toBe(1);
    expect(await f.running()).toEqual([f.other.id]);
    await expect(f.setStatus(f.old.id, 'active')).rejects.toThrow('approved creative');
    await expect(content(f, { headline: 'x' })).rejects.toThrow('approved ad');
    const next = await f.replace();
    expect((await f.get(waiting.id)).status).toBe('archived');
    expect(await f.running()).toEqual([f.other.id]);
    await f.decide(next.id, 'primary', 'approved');
    await f.decide(next.id, 'manager', 'approved');
    expect(await f.running()).toEqual([next.id, f.other.id].sort());
  });

  test('a stop and a wording save at the same moment always end with the ad stopped', async () => {
    for (let round = 0; round < 6; round++) {
      const f = await fixture(), control = await f.control();
      const [stopped] = await Promise.allSettled([stop(f.old.id), campaigns.updateLiveCreativeContent(f.campaign.id, f.old.id, f.owner, { ...control, headline: 'Race' })]);
      expect(stopped.status).toBe('fulfilled');
      expect((await f.get(f.old.id)).reviewStatus).toBe('rejected');
    }
  }, 60000);

  describe('category requests', () => {
    async function categoryFixture() {
      const f = await fixture(), id = f.campaign.id;
      await pool.query("update ads_campaigns set category='Technology', status='active' where id=$1", [id]);
      const ask = async (category: string, owner = f.owner, control?: any) => categories.request(id, owner, category, control ?? await f.control());
      const campaign = async () => (await db.select().from(schema.adsCampaigns).where(eq(schema.adsCampaigns.id, id)))[0];
      const open = async () => (await categories.forOwner(id, f.owner)).change;
      const review = async (changeId: string, stage: 'primary' | 'manager', decision: 'approved' | 'rejected' = 'approved', actor = stage === 'primary' ? reviewer : manager, extra: any = {}) =>
        categories.review(changeId, actor, { requestId: randomUUID(), expectedRevision: 1, stage, decision, ...(decision === 'rejected' ? { reasonCode: 'PROHIBITED', advertiserNote: 'Wrong category' } : {}), ...extra });
      const queued = async () => (await categories.queue()).items.find(item => item.campaignId === id);
      return { ...f, id, ask, campaign, open, review, queued };
    }

    test('the campaign keeps running with its old category until the second approval', async () => {
      const f = await categoryFixture(), before = await f.campaign(), running = await f.running();
      const { change } = await f.ask(' Finance ');
      expect(change).toMatchObject({ fromCategory: 'Technology', toCategory: 'Finance', status: 'pending' });
      expect(await f.campaign()).toEqual(before);
      expect(await f.queued()).toMatchObject({ currentCategory: 'Technology', toCategory: 'Finance', status: 'pending' });
      const opened = await f.control();
      await f.review(change!.id, 'primary');
      expect(await f.campaign()).toEqual(before);
      await f.review(change!.id, 'manager');
      expect(await f.campaign()).toEqual({ ...before, category: 'Finance' });
      expect(await f.running()).toEqual(running);
      expect(await f.open()).toBeNull();
      expect(await f.queued()).toBeUndefined();
      await campaigns.saveCampaign(f.id, f.owner, { ...opened, title: 'Saved from a page opened earlier' }, true);
      expect(await f.campaign()).toMatchObject({ title: 'Saved from a page opened earlier', category: 'Finance' });
    });

    test.each(['primary', 'manager'] as const)('a rejection at the %s review changes nothing, and the owner sees why and can dismiss it', async stage => {
      const f = await categoryFixture(), { change } = await f.ask('Finance');
      if (stage === 'manager') await f.review(change!.id, 'primary');
      await expect(categories.review(change!.id, stage === 'primary' ? reviewer : manager, { requestId: randomUUID(), expectedRevision: 1, stage, decision: 'rejected' })).rejects.toThrow('reason');
      await f.review(change!.id, stage, 'rejected');
      expect((await f.campaign()).category).toBe('Technology');
      expect(await f.open()).toMatchObject({ status: 'rejected', reason: 'Prohibited material', advertiserNote: 'Wrong category' });
      expect(await f.open()).not.toHaveProperty('primaryReviewerId');
      await categories.withdraw(f.id, f.owner, await f.control());
      expect(await f.open()).toBeNull();
    });

    test('refuses other people, the wrong reviewer, the same category and a campaign that is not live', async () => {
      const f = await categoryFixture(), stranger = await user();
      await expect(f.ask('Finance', stranger)).rejects.toThrow('not found');
      await expect(categories.forOwner(f.id, stranger)).rejects.toThrow('not found');
      await expect(f.ask('technology')).rejects.toThrow('already uses');
      const { change } = await f.ask('Finance');
      await expect(categories.withdraw(f.id, stranger, await f.control())).rejects.toThrow('not found');
      await expect(f.review(change!.id, 'primary', 'approved', stranger)).rejects.toThrow('staff role');
      await expect(f.review(change!.id, 'manager')).rejects.toThrow('changed');
      await expect(f.review(change!.id, 'primary', 'approved', manager)).rejects.toThrow('staff role');
      await f.review(change!.id, 'primary');
      await expect(f.review(change!.id, 'primary')).rejects.toThrow('changed');
      await pool.query("update ads_campaigns set status='suspended' where id=$1", [f.id]);
      await expect(f.review(change!.id, 'manager')).rejects.toThrow('changed');
      expect(await f.queued()).toBeUndefined();
      await expect(f.ask('Health')).rejects.toThrow('approved campaign');
      expect((await f.campaign()).category).toBe('Technology');
    });

    test('repeated requests change nothing, a newer request replaces the waiting one, and a full review restart ends it', async () => {
      const f = await categoryFixture(), control = await f.control();
      const first = await f.ask('Finance', f.owner, control), again = await f.ask('Finance', f.owner, control);
      expect(again.change!.id).toBe(first.change!.id);
      const second = await f.ask('Health');
      await expect(f.review(first.change!.id, 'primary')).rejects.toThrow('changed');
      const requestId = randomUUID();
      await f.review(second.change!.id, 'primary', 'approved', reviewer, { requestId });
      await f.review(second.change!.id, 'primary', 'approved', reviewer, { requestId });
      expect((await pool.query("select count(*)::int n from ads_campaign_changes where campaign_id=$1 and action='category_primary_approved'", [f.id])).rows[0].n).toBe(1);
      await campaigns.beginEdit(f.id, f.owner, { ...await f.control(), submissionId: (await f.campaign()).currentSubmissionId });
      expect(await f.open()).toBeNull();
      await expect(f.review(second.change!.id, 'manager')).rejects.toThrow('changed');
      expect((await f.campaign()).category).toBe('Technology');
    });

    test('an approval and a withdrawal at the same moment never disagree', async () => {
      for (let round = 0; round < 6; round++) {
        const f = await categoryFixture(), { change } = await f.ask('Finance');
        await f.review(change!.id, 'primary');
        const control = await f.control();
        const [approval, withdrawal] = await Promise.allSettled([f.review(change!.id, 'manager'), categories.withdraw(f.id, f.owner, control)]);
        expect([approval.status, withdrawal.status].sort()).toEqual(['fulfilled', 'rejected']);
        expect((await f.campaign()).category).toBe(approval.status === 'fulfilled' ? 'Finance' : 'Technology');
      }
    }, 60000);
  });
});
