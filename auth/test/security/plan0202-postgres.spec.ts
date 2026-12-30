import { randomUUID } from 'crypto';
import * as dns from 'dns/promises';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from '@crimfig/database/schema';
import { AdsOperationsService } from '../../../api/ads-api/src/modules/ads-operations/ads-operations.service';
import { ModerationService } from '../../../api/ads-api/src/modules/moderation/moderation.service';
import { SubmissionReviewService } from '../../../api/ads-api/src/modules/moderation/submission-review.service';
import { AdsStaffGrants } from '../../../api/ads-api/src/modules/security/ads-staff-grants';
import { VerificationService } from '../../../api/ads-api/src/modules/verification/verification.service';
import { resolveTxtDnsProof } from '../../../api/ads-api/src/modules/verification/dns-proof-resolver';
import { securityNoticeText } from '../../src/modules/email/security-notice-text';

jest.mock('dns/promises', () => ({ ...jest.requireActual('dns/promises'), resolveTxt: jest.fn() }));
jest.mock('../../../api/ads-api/src/modules/verification/dns-proof-resolver', () => ({ resolveTxtDnsProof: jest.fn() }));
const run = process.env.PLAN0202_PG_URL ? describe : describe.skip;

/** Real migrations and real services on a temporary local database. Only DNS answers are replaced. */
run('PLAN-0201 and PLAN-0202 phase 2 on PostgreSQL', () => {
  let pool: Pool, db: any, reviews: SubmissionReviewService, moderation: ModerationService, operations: AdsOperationsService, verification: VerificationService;
  let admin: string, reviewer: string, manager: string, both: string;
  const rows = async (query: string, params: any[] = []) => (await pool.query(query, params)).rows;
  const user = async () => {
    const id = randomUUID();
    await pool.query("insert into users(id,email,status) values($1,$2,'ACTIVE')", [id, `${id}@example.test`]);
    return id;
  };

  beforeAll(async () => {
    const url = new URL(process.env.PLAN0202_PG_URL!);
    if (url.hostname !== '127.0.0.1' || url.port !== '25462' || url.pathname !== '/plan0009_test' || url.username !== 'plan0009test') throw Error('Refusing non-disposable database');
    pool = new Pool({ connectionString: url.href, max: 10 });
    db = drizzle(pool, { schema });
    [admin, reviewer, manager, both] = [await user(), await user(), await user(), await user()];
    const roles: Record<string, string[]> = { [admin]: ['ads_admin'], [reviewer]: ['ads_reviewer'], [manager]: ['ads_manager'], [both]: ['ads_reviewer', 'ads_manager'] };
    for (const [id, keys] of Object.entries(roles)) for (const key of keys) await pool.query("insert into platform_user_role_grants(user_id,role_key,scope,state,source) values($1,$2,'ads','active','fixture')", [id, key]);
    const grants = new AdsStaffGrants(db);
    moderation = new ModerationService(db, grants);
    reviews = new SubmissionReviewService(db, moderation, grants);
    operations = new AdsOperationsService(db);
    verification = new VerificationService(db);
  }, 30000);
  afterAll(async () => { await pool?.end(); });

  /** A submitted campaign with one ad group for each number of ads. */
  async function submitted(groups = [2], options: { submittedAt?: Date; title?: string; owner?: string } = {}) {
    const owner = options.owner ?? await user(), submissionId = randomUUID();
    const [campaign] = await db.insert(schema.adsCampaigns).values({ advertiserId: owner, title: options.title ?? 'Fixture', budgetUsdCents: 1000, remainingBudgetUsdCents: 1000,
      status: 'under_review', moderationStatus: 'pending_primary_review', contentRevision: 1, currentSubmissionId: submissionId }).returning();
    const stacks = await db.insert(schema.adsCreativeStacks).values(groups.map((_, i) => ({ campaignId: campaign.id, name: `Group ${i + 1}`, position: i + 1 }))).returning();
    const creatives = await db.insert(schema.adsCreatives).values(groups.flatMap((count, i) => Array.from({ length: count }, (_, n) => ({ campaignId: campaign.id, adStackId: stacks[i].id,
      adType: 'text', adFormat: 'card', headline: `Ad ${i + 1}.${n + 1}`, destinationUrl: 'https://ad.example.test/', status: 'active', reviewStatus: 'pending' })))).returning();
    await db.insert(schema.adsCampaignSubmissions).values({ id: submissionId, campaignId: campaign.id, actorId: owner, requestId: randomUUID(), contentRevision: 1, fingerprint: 'x',
      snapshot: { campaign, stacks, creatives, targets: [] }, snapshotHash: 'x', state: 'submitted', submittedAt: options.submittedAt ?? new Date() });
    const ids = creatives.map((ad: any) => ad.id) as string[];
    const body = (rejected: string[] = [], extra: object = {}) => ({ requestId: randomUUID(), expectedRevision: 1, submissionId, approvedAdIds: ids.filter(id => !rejected.includes(id)),
      rejectedAds: rejected.map(id => ({ id, reasonCode: 'BROKEN_URL', advertiserNote: 'The page is empty.' })), ...extra });
    const state = async () => ({
      campaign: (await rows('select status, moderation_status from ads_campaigns where id=$1', [campaign.id]))[0],
      stacks: (await rows('select review_status from ads_creative_stacks where campaign_id=$1 order by position', [campaign.id])).map(row => row.review_status),
      ads: Object.fromEntries((await rows('select id, review_status from ads_creatives where campaign_id=$1', [campaign.id])).map(row => [row.id, row.review_status])),
    });
    const decisions = () => rows('select target_type, target_id, stage, decision, reviewer_id from ads_moderation_decisions where submission_id=$1', [submissionId]);
    const emails = () => rows('select kind, user_id, detail from security_email_outbox where user_id=$1', [owner]);
    return { owner, campaign, stacks, ids, submissionId, body, state, decisions, emails };
  }

  test('one admin press records both reviews of every item and starts the campaign', async () => {
    const f = await submitted([2, 1]);
    const result = await reviews.review(f.campaign.id, admin, f.body([f.ids[0]]));
    expect(result).toMatchObject({ outcome: 'finished', status: 'active', approvedAds: 2, rejectedAds: 1 });
    expect(await f.state()).toEqual({ campaign: { status: 'active', moderation_status: 'approved' }, stacks: ['approved', 'approved'],
      ads: { [f.ids[0]]: 'rejected', [f.ids[1]]: 'approved', [f.ids[2]]: 'approved' } });
    const saved = await f.decisions();
    // The rejected ad has one decision. The other two ads, two groups and the campaign have two each.
    expect(saved).toHaveLength(11);
    expect(saved.filter(item => item.target_id === f.ids[0])).toEqual([expect.objectContaining({ stage: 'primary', decision: 'rejected', reviewer_id: admin })]);
    expect(saved.filter(item => item.target_id === f.ids[1]).map(item => item.stage).sort()).toEqual(['manager', 'primary']);
    // The same filter delivery uses to choose ads.
    expect((await rows("select id from ads_creatives where campaign_id=$1 and status='active' and review_status='approved'", [f.campaign.id])).map(row => row.id).sort()).toEqual([f.ids[1], f.ids[2]].sort());
    const [email, ...more] = await f.emails();
    expect(more).toEqual([]);
    expect(email).toEqual({ kind: 'campaign_approved', user_id: f.owner, detail: { campaignId: f.campaign.id, title: 'Fixture', rejectedAds: 1 } });
  });

  test('repeating a request, even at the same moment, changes nothing more; a changed one is refused', async () => {
    const f = await submitted(), body = f.body();
    const [first, second] = await Promise.all([reviews.review(f.campaign.id, admin, body), reviews.review(f.campaign.id, admin, body)]);
    expect(second).toEqual(first);
    expect(await reviews.review(f.campaign.id, admin, body)).toEqual(first);
    expect(await f.decisions()).toHaveLength(8);
    expect(await f.emails()).toHaveLength(1);
    await expect(reviews.review(f.campaign.id, admin, { ...f.body([f.ids[0]]), requestId: body.requestId })).rejects.toThrow(/request changed/);
    await expect(reviews.review(f.campaign.id, admin, f.body())).rejects.toThrow(/no longer waiting/);
  });

  test('two different people each decide once, and only the second starts the campaign', async () => {
    const f = await submitted([2]);
    await expect(reviews.review(f.campaign.id, manager, f.body())).rejects.toThrow(/role cannot/);
    expect(await reviews.review(f.campaign.id, reviewer, f.body([f.ids[0]]))).toMatchObject({ outcome: 'waiting_for_second_review', status: 'under_review' });
    expect(await f.emails()).toEqual([]);
    const next = await reviews.detail(f.submissionId, manager);
    expect(next).toMatchObject({ stage: 'manager', finishes: true, canReview: true });
    expect(next.ads.map(ad => ad.id)).toEqual([f.ids[1]]);
    await expect(reviews.review(f.campaign.id, reviewer, { ...f.body(), approvedAdIds: [f.ids[1]] })).rejects.toThrow(/role cannot/);
    expect(await reviews.review(f.campaign.id, manager, { ...f.body(), approvedAdIds: [f.ids[1]] })).toMatchObject({ outcome: 'finished', status: 'active' });
    expect(await f.emails()).toHaveLength(1);
  });

  test('a person with both roles cannot do both reviews, and nothing is saved when they try', async () => {
    const f = await submitted([1]);
    await reviews.review(f.campaign.id, both, f.body());
    expect(await reviews.detail(f.submissionId, both)).toMatchObject({ canReview: false, blocker: expect.stringMatching(/different manager/) });
    const before = await f.state();
    await expect(reviews.review(f.campaign.id, both, f.body())).rejects.toThrow(/different manager/);
    expect(await f.state()).toEqual(before);
    expect(await f.decisions()).toHaveLength(3);
  });

  test.each([
    ['an ad the reviewer was not shown', (f: any) => ({ ...f.body(), approvedAdIds: f.ids.slice(1) }), /waiting for review changed/],
    ['the same ad twice', (f: any) => ({ ...f.body(), approvedAdIds: [f.ids[0], f.ids[0]] }), /waiting for review changed/],
    ['a changed campaign', (f: any) => ({ ...f.body(), expectedRevision: 2 }), /changed/],
    ['a rejection without a reason', (f: any) => ({ ...f.body([f.ids[0]]), rejectedAds: [{ id: f.ids[0], advertiserNote: ' ' }] }), /listed reason/],
    ['an unknown reason', (f: any) => ({ ...f.body([f.ids[0]]), rejectedAds: [{ id: f.ids[0], reasonCode: 'MADE_UP' }] }), /listed reason/],
  ])('refuses %s and saves nothing', async (_name, change, message) => {
    const f = await submitted(), before = await f.state();
    await expect(reviews.review(f.campaign.id, admin, change(f))).rejects.toThrow(message as RegExp);
    expect(await f.state()).toEqual(before);
    expect(await f.decisions()).toEqual([]);
    expect(await f.emails()).toEqual([]);
  });

  test('a failure in the last step undoes every item', async () => {
    const f = await submitted([3]), before = await f.state(), decide = moderation.decide.bind(moderation);
    const spy = jest.spyOn(moderation, 'decide').mockImplementation(((...args: any[]) => args[1] === 'campaign' && args[3] === 'manager' ? Promise.reject(new Error('stopped')) : (decide as any)(...args)) as any);
    await expect(reviews.review(f.campaign.id, admin, f.body())).rejects.toThrow('stopped');
    spy.mockRestore();
    expect(await f.state()).toEqual(before);
    expect(await f.decisions()).toEqual([]);
  });

  test('an owner cannot review their own campaign', async () => {
    const f = await submitted([1], { owner: admin });
    expect(await reviews.detail(f.submissionId, admin)).toMatchObject({ canReview: false, blocker: expect.stringMatching(/own campaigns/) });
    await expect(reviews.review(f.campaign.id, admin, f.body())).rejects.toThrow(/own campaigns/);
  });

  test('rejecting every ad, or the campaign itself, rejects the campaign and says why in plain words', async () => {
    const f = await submitted([1, 1]);
    expect(await reviews.review(f.campaign.id, admin, f.body(f.ids))).toMatchObject({ outcome: 'rejected', status: 'rejected' });
    expect((await f.state()).stacks).toEqual(['rejected', 'rejected']);
    const whole = await submitted([2]);
    const body = { ...whole.body(), approvedAdIds: [], rejectCampaign: { reasonCode: 'BUDGET_OR_TARGETING_ISSUE' } };
    expect(await reviews.review(whole.campaign.id, reviewer, body)).toMatchObject({ outcome: 'rejected' });
    for (const [item, words] of [[f, /problem with the link.*The page is empty\./], [whole, /budget or targeting/]] as const) {
      const [email, ...more] = await item.emails();
      expect(more).toEqual([]);
      const text = securityNoticeText(email.kind, email.detail);
      expect(text.body).toMatch(words);
      expect(JSON.stringify([email, text])).not.toMatch(/BROKEN_URL|BUDGET_OR/);
      expect(text.link?.path).toBe(`/campaigns/${item.campaign.id}`);
      await expect(reviews.detail(item.submissionId, admin)).rejects.toThrow(/no longer waiting/);
    }
  });

  test('a single-item rejection emails the advertiser note and never the private note', async () => {
    const f = await submitted([1]);
    await moderation.decide(f.campaign.id, 'campaign', f.campaign.id, 'primary', { requestId: randomUUID(), expectedRevision: 1, submissionId: f.submissionId, reviewerId: reviewer,
      decision: 'rejected', reasonCode: 'LOW_QUALITY', advertiserNote: 'Use a sharper picture.', internalNote: 'PRIVATE', note: 'PRIVATE' });
    const [email] = await f.emails();
    expect(email.detail.reason).toBe('The ad is incomplete or its quality is too low. Use a sharper picture.');
    expect(JSON.stringify(email)).not.toContain('PRIVATE');
  });

  test('a new ad on a running campaign is reviewed alone, beside the ad it replaces', async () => {
    const f = await submitted([2]);
    await reviews.review(f.campaign.id, admin, f.body());
    await db.update(schema.adsCampaigns).set({ approvedSubmissionId: f.submissionId, approvedRevision: 1 }).where(eq(schema.adsCampaigns.id, f.campaign.id));
    const [next] = await db.insert(schema.adsCreatives).values({ campaignId: f.campaign.id, adStackId: f.stacks[0].id, adType: 'text', adFormat: 'card', headline: 'New words', replacesCreativeId: f.ids[0],
      destinationUrl: 'https://new.example.test/', status: 'active', reviewStatus: 'pending' }).returning();
    const [scoped] = await db.insert(schema.adsCampaignSubmissions).values({ campaignId: f.campaign.id, actorId: f.owner, requestId: randomUUID(), contentRevision: 1, fingerprint: 'x',
      snapshot: { campaign: f.campaign, stacks: f.stacks, creatives: [next], scope: { creativeIds: [next.id], stackIds: [] } }, snapshotHash: 'x', state: 'submitted', submittedAt: new Date() }).returning();
    const detail = await reviews.detail(scoped.id, admin);
    expect(detail).toMatchObject({ kind: 'new_ads', ads: [{ id: next.id, headline: 'New words', replaces: { id: f.ids[0], headline: 'Ad 1.1' } }] });
    const body = { requestId: randomUUID(), expectedRevision: 1, submissionId: scoped.id, approvedAdIds: [next.id], rejectedAds: [] };
    await expect(reviews.review(f.campaign.id, admin, { ...body, approvedAdIds: [], rejectCampaign: { reasonCode: 'LOW_QUALITY' } })).rejects.toThrow(/Only a whole campaign/);
    expect(await reviews.review(f.campaign.id, admin, body)).toMatchObject({ outcome: 'finished', status: 'active' });
    expect((await rows("select id from ads_creatives where campaign_id=$1 and status='active' and review_status='approved'", [f.campaign.id])).map(row => row.id).sort()).toEqual([f.ids[1], next.id].sort());
    expect((await f.emails()).map(email => email.kind).sort()).toEqual(['campaign_approved', 'new_ads_reviewed']);
  });

  test('the list has one row for each campaign, oldest first, and leaves out finished ones', async () => {
    const newer = await submitted([2, 3], { submittedAt: new Date('2001-01-02'), title: 'newer' });
    const older = await submitted([1], { submittedAt: new Date('2001-01-01'), title: 'older' });
    const refused = await submitted([2], { submittedAt: new Date('2000-01-01'), title: 'refused' });
    await reviews.review(refused.campaign.id, admin, { ...refused.body(), approvedAdIds: [], rejectCampaign: { reasonCode: 'PROHIBITED' } });
    const list = await reviews.list(reviewer);
    expect(list.items.slice(0, 2)).toEqual([expect.objectContaining({ title: 'older', adCount: 1, kind: 'campaign', stage: 'reviewer', canReview: true }),
      expect.objectContaining({ title: 'newer', adCount: 5, submissionId: newer.submissionId })]);
    expect(list.items.some(item => item.campaignId === refused.campaign.id)).toBe(false);
    expect((await reviews.list(manager)).items[0].canReview).toBe(false);
    await reviews.review(older.campaign.id, admin, older.body());
    expect((await reviews.list(admin)).items[0].title).toBe('newer');
  });

  test('forty ads are decided well inside the time a page waits', async () => {
    const f = await submitted([20, 20]), start = Date.now();
    expect(await reviews.review(f.campaign.id, admin, f.body([f.ids[3]]))).toMatchObject({ outcome: 'finished', approvedAds: 39 });
    const took = Date.now() - start;
    console.log(`40 ads: ${took} ms`);
    expect(took).toBeLessThan(10000);
  }, 30000);

  test('reviewing together keeps the same audit trail as reviewing one by one', async () => {
    const together = await submitted([2]), apart = await submitted([2]);
    await reviews.review(together.campaign.id, admin, together.body([together.ids[0]]));
    const step = (type: any, id: string, stage: any, decision: any = 'approved') => moderation.decide(apart.campaign.id, type, id, stage, { requestId: randomUUID(), expectedRevision: 1,
      submissionId: apart.submissionId, reviewerId: admin, decision, ...(decision === 'rejected' ? { reasonCode: 'BROKEN_URL' } : {}) });
    await step('creative', apart.ids[0], 'primary', 'rejected');
    await step('creative', apart.ids[1], 'primary');
    await step('stack', apart.stacks[0].id, 'primary');
    await step('campaign', apart.campaign.id, 'primary');
    await step('creative', apart.ids[1], 'manager');
    await step('stack', apart.stacks[0].id, 'manager');
    await step('campaign', apart.campaign.id, 'manager');
    const trail = async (f: typeof apart) => (await rows('select action, before_hash, after_hash, after_snapshot from ads_campaign_changes where campaign_id=$1', [f.campaign.id]))
      .map(item => `${item.action} same:${item.before_hash === item.after_hash} ${item.after_snapshot.campaign.status} ${item.after_snapshot.campaign.moderationStatus}`).sort();
    expect(await trail(together)).toEqual(await trail(apart));
    expect(await trail(apart)).toHaveLength(7);
    expect(await apart.emails()).toHaveLength(1);
  }, 30000);

  async function site(values: Record<string, unknown> = {}) {
    const owner = await user(), token = randomUUID();
    const [promoter] = await db.insert(schema.adsPromoters).values({ userId: owner, type: 'WEBSITE' }).returning();
    const domain = `${randomUUID()}.example.test`;
    const [website] = await db.insert(schema.adsPromoterWebsites).values({ promoterId: promoter.id, domain, url: `https://${domain}`, verificationToken: token, verificationMethod: 'dns_txt', ...values }).returning();
    const read = async () => (await rows('select policy_status, policy_revision, verification_status from ads_promoter_websites where id=$1', [website.id]))[0];
    const emails = () => rows('select kind, detail from security_email_outbox where user_id=$1 order by created_at', [owner]);
    const check = () => { jest.mocked(dns.resolveTxt).mockResolvedValue([[`crimfig-site-verification=${token}`]]); return verification.verifyWebsite(promoter.id, website.id, 'dns_txt'); };
    return { owner, promoter, website, read, emails, check };
  }

  test('confirming ownership sends a new website for approval once and never approves it', async () => {
    const s = await site();
    await s.check();
    expect(await s.read()).toEqual({ policy_status: 'pending_approval', policy_revision: 2, verification_status: 'verified' });
    await pool.query("update ads_promoter_websites set last_verification_attempt_at = now() - interval '1 day' where id=$1", [s.website.id]);
    await s.check();
    expect((await s.read()).policy_revision).toBe(2);
    expect(await rows("select actor_role from ads_supply_state_history where entity_id=$1 and dimension='policy_status'", [s.website.id])).toEqual([{ actor_role: 'owner' }]);
  });

  test.each(['rejected', 'suspended', 'approved', 'testing', 'pending_approval'])('confirming ownership again does not change a website that is %s', async (policyStatus) => {
    const s = await site({ policyStatus, policyRevision: 4 });
    await s.check();
    expect(await s.read()).toEqual({ policy_status: policyStatus, policy_revision: 4, verification_status: 'verified' });
  });

  test('each website decision sends one email to its owner, even when it is saved again', async () => {
    const s = await site({ policyStatus: 'pending_approval', verificationStatus: 'verified', verificationExpiresAt: new Date(Date.now() + 86400000) });
    await operations.reviewWebsitePolicy(s.website.id, 'approved', undefined, admin);
    await operations.reviewWebsitePolicy(s.website.id, 'approved', undefined, admin);
    await operations.reviewWebsitePolicy(s.website.id, 'rejected', 'The website is empty', admin);
    await operations.reviewWebsitePolicy(s.website.id, 'suspended', 'PRIVATE', admin);
    const sent = await s.emails();
    expect(sent.map(item => item.kind)).toEqual(['website_approved', 'website_rejected']);
    expect(securityNoticeText(sent[1].kind, sent[1].detail).body).toContain('Reason: The website is empty.');
  });

  test('a lost proof found by the daily check sends one email', async () => {
    const s = await site({ verificationStatus: 'verified', policyStatus: 'approved', verificationExpiresAt: new Date(Date.now() - 1000) });
    jest.mocked(dns.resolveTxt).mockResolvedValue([]);
    jest.mocked(resolveTxtDnsProof).mockResolvedValue({ isVerified: false, provider: 'cloudflare', status: 'proof_absent', errorMessage: null });
    await verification['renewRequestedWebsite'](s.website);
    expect((await s.read()).verification_status).toBe('failed');
    const sent = await s.emails();
    expect(sent).toEqual([{ kind: 'website_proof_lost', detail: { websiteId: s.website.id, domain: s.website.domain } }]);
    expect(securityNoticeText(sent[0].kind, sent[0].detail).link?.path).toMatch(/#ownership-verification$/);
  });
});
