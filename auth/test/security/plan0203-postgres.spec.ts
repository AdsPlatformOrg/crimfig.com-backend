import { randomUUID } from 'crypto';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from '@crimfig/database/schema';
import { CampaignsService } from '../../../api/ads-api/src/modules/campaigns/campaigns.service';

const run = process.env.PLAN0203_PG_URL ? describe : describe.skip;

/** Real migrations and the real campaign service. */
run('PLAN-0203 review reasons and finished campaigns on PostgreSQL', () => {
  let pool: Pool, db: any, campaigns: CampaignsService, reviewer: string;

  beforeAll(async () => {
    const url = new URL(process.env.PLAN0203_PG_URL!);
    if (url.hostname !== '127.0.0.1' || url.port !== '25456' || url.pathname !== '/plan0009_test' || url.username !== 'plan0009test') throw Error('Refusing non-disposable database');
    pool = new Pool({ connectionString: url.href, max: 6 });
    db = drizzle(pool, { schema });
    campaigns = new CampaignsService(db, {} as any, { getPlacesByIds: async () => [] } as any);
    reviewer = await user();
  }, 30000);
  afterAll(async () => { await pool?.end(); });

  async function user() {
    const id = randomUUID();
    await pool.query("insert into users(id,email,status) values($1,$2,'ACTIVE')", [id, `${id}@example.test`]);
    return id;
  }
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);

  async function submit(campaignId: string, owner: string, submittedAt: Date, scope?: object) {
    const [row] = await db.insert(schema.adsCampaignSubmissions).values({ campaignId, actorId: owner, requestId: randomUUID(), contentRevision: 1,
      fingerprint: 'x', snapshot: scope ? { scope } : {}, snapshotHash: 'x', state: 'submitted', submittedAt }).returning();
    return row.id as string;
  }
  async function decide(submissionId: string, targetType: string, targetId: string, extra: object = {}) {
    await db.insert(schema.adsModerationDecisions).values({ targetType, targetId, submissionId, reviewerId: reviewer, decision: 'rejected', ...extra });
  }
  async function rejected() {
    const owner = await user();
    const [campaign] = await db.insert(schema.adsCampaigns).values({ advertiserId: owner, title: 'Rejected', budgetUsdCents: 1000, remainingBudgetUsdCents: 1000,
      status: 'rejected', moderationStatus: 'rejected', contentRevision: 1 }).returning();
    const [stack] = await db.insert(schema.adsCreativeStacks).values({ campaignId: campaign.id, name: 'Ad Stack #1', position: 1 }).returning();
    const [ad] = await db.insert(schema.adsCreatives).values({ campaignId: campaign.id, adStackId: stack.id, adType: 'image', adFormat: 'card',
      destinationUrl: 'https://ad.example.test/', status: 'active', reviewStatus: 'rejected', rejectionReason: 'LOW_QUALITY' }).returning();
    const submissionId = await submit(campaign.id, owner, minutesAgo(60));
    await db.update(schema.adsCampaigns).set({ currentSubmissionId: submissionId }).where(eq(schema.adsCampaigns.id, campaign.id));
    const details = () => campaigns.getCampaignDetails(campaign.id, owner) as any;
    return { owner, campaign, stack, ad, submissionId, details };
  }

  test('shows the code and the advertiser note, and never the private notes', async () => {
    const f = await rejected();
    await decide(f.submissionId, 'creative', f.ad.id, { reasonCode: 'LOW_QUALITY', advertiserNote: 'Use a sharper picture.', internalNote: 'PRIVATE-A', note: 'PRIVATE-B' });
    await decide(f.submissionId, 'campaign', f.campaign.id, { reasonCode: 'SUPER_ADMIN_EMERGENCY_OVERRIDE', isEmergencyOverride: true, overrideReason: 'PRIVATE-C' });
    const details = await f.details();
    expect(details.reviewFeedback).toHaveLength(2);
    expect(details.reviewFeedback.find((item: any) => item.targetType === 'creative')).toEqual({ targetType: 'creative', targetId: f.ad.id,
      reasonCode: 'LOW_QUALITY', advertiserNote: 'Use a sharper picture.', decidedAt: expect.any(Date) });
    expect(details.reviewFeedback.find((item: any) => item.targetType === 'campaign').reasonCode).toBeNull();
    expect(JSON.stringify(details)).not.toMatch(/PRIVATE|EMERGENCY/);
    expect(JSON.stringify(details.reviewFeedback)).not.toContain(reviewer);
    expect(details.adStacks[0].name).toBe('Ad group #1');
  });

  test('keeps reasons while the owner edits and hides them after the next submit', async () => {
    const f = await rejected();
    await decide(f.submissionId, 'creative', f.ad.id, { reasonCode: 'LOW_QUALITY' });
    await campaigns.beginEdit(f.campaign.id, f.owner, { requestId: randomUUID(), expectedRevision: 1, submissionId: f.submissionId });
    const editing = await f.details();
    expect(editing).toMatchObject({ status: 'draft', moderationStatus: 'draft' });
    expect(editing.creatives[0]).toMatchObject({ reviewStatus: 'pending', rejectionReason: null });
    expect(editing.reviewFeedback).toHaveLength(1);
    await submit(f.campaign.id, f.owner, new Date());
    expect((await f.details()).reviewFeedback).toEqual([]);
  });

  test('a newer approval replaces a rejection, and a replacement has its own reason', async () => {
    const f = await rejected();
    await decide(f.submissionId, 'creative', f.ad.id, { reasonCode: 'LOW_QUALITY', createdAt: minutesAgo(50) });
    await decide(f.submissionId, 'creative', f.ad.id, { decision: 'approved', createdAt: minutesAgo(40) });
    const [next] = await db.insert(schema.adsCreatives).values({ campaignId: f.campaign.id, adStackId: f.stack.id, adType: 'image', adFormat: 'card', replacesCreativeId: f.ad.id,
      destinationUrl: 'https://next.example.test/', status: 'active', reviewStatus: 'rejected' }).returning();
    const scoped = await submit(f.campaign.id, f.owner, minutesAgo(30), { creativeIds: [next.id], stackIds: [] });
    await decide(scoped, 'creative', next.id, { advertiserNote: 'The link does not open.' });
    await decide(f.submissionId, 'stack', f.stack.id, { reasonCode: 'OTHER' });
    const feedback = (await f.details()).reviewFeedback;
    expect(feedback.map((item: any) => item.targetId).sort()).toEqual([next.id, f.stack.id].sort());
  });

  test("another advertiser cannot read the reasons", async () => {
    const f = await rejected();
    await decide(f.submissionId, 'creative', f.ad.id, { reasonCode: 'LOW_QUALITY' });
    await expect(campaigns.getCampaignDetails(f.campaign.id, await user())).rejects.toThrow('not found');
  });

  test('ended and used-up campaigns list as finished without changing what is stored', async () => {
    const owner = await user(), base = { advertiserId: owner, budgetUsdCents: 1000, remainingBudgetUsdCents: 1000, moderationStatus: 'approved' as const };
    await db.insert(schema.adsCampaigns).values([
      { ...base, title: 'running', status: 'active' }, { ...base, title: 'runs until tomorrow', status: 'active', endsAt: minutesAgo(-1440) },
      { ...base, title: 'ended', status: 'active', endsAt: minutesAgo(5) }, { ...base, title: 'ended while paused', status: 'paused', endsAt: minutesAgo(5) },
      { ...base, title: 'used up', status: 'active', remainingBudgetUsdCents: 0 }, { ...base, title: 'stored as completed', status: 'completed' },
      { ...base, title: 'paused', status: 'paused' }, { ...base, title: 'in review', status: 'paused', moderationStatus: 'pending_primary_review', endsAt: minutesAgo(5) },
      { ...base, title: 'draft', status: 'draft', moderationStatus: 'draft', endsAt: minutesAgo(5) },
    ]);
    const titles = async (status: string) => (await campaigns.campaignPage(owner, status)).items.map(item => item.title).sort();
    expect(await titles('completed')).toEqual(['ended', 'ended while paused', 'stored as completed', 'used up']);
    expect(await titles('active')).toEqual(['running', 'runs until tomorrow']);
    expect(await titles('paused')).toEqual(['paused']);
    expect(await titles('under_review')).toEqual(['in review']);
    expect(await titles('draft')).toEqual(['draft']);
    const page = await campaigns.campaignPage(owner);
    expect(page.counts).toEqual({ all: 9, active: 2, completed: 4, paused: 1, under_review: 1, draft: 1 });
    const { rows } = await pool.query("select status from ads_campaigns where advertiser_id=$1 and title='ended'", [owner]);
    expect(rows[0].status).toBe('active');
  });
});
