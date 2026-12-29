import { randomUUID } from 'crypto';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '@crimfig/database/schema';
import { AdsOperationsService } from '../../../api/ads-api/src/modules/ads-operations/ads-operations.service';
import { AdminPlatformMetricsService } from '../../../api/ads-api/src/modules/ecosystem/admin-platform-metrics.service';
import { PromotersService } from '../../../api/ads-api/src/modules/promoters/promoters.service';

const run = process.env.PLAN0201_PG_URL ? describe : describe.skip;

/** Real migrations and real services on a temporary local database with made-up accounts. */
run('PLAN-0201 and PLAN-0202 phase 1 on PostgreSQL', () => {
  let pool: Pool, db: any, operations: AdsOperationsService, promoters: PromotersService, staff: string;
  const rows = async (query: string, params: any[] = []) => (await pool.query(query, params)).rows;
  const user = async () => {
    const id = randomUUID();
    await pool.query("insert into users(id,email,status) values($1,$2,'ACTIVE')", [id, `${id}@example.test`]);
    return id;
  };
  const site = async (values: Record<string, unknown> = {}) => {
    const [promoter] = await db.insert(schema.adsPromoters).values({ userId: await user(), type: 'WEBSITE' }).returning();
    const domain = `${randomUUID()}.example.test`;
    const [website] = await db.insert(schema.adsPromoterWebsites).values({
      promoterId: promoter.id, domain, url: `https://${domain}`, verificationToken: randomUUID(), verificationMethod: 'dns_txt',
      verificationStatus: 'verified', verificationExpiresAt: new Date(Date.now() + 86400000), policyStatus: 'pending_approval', ...values,
    }).returning();
    return { promoter, website };
  };
  const slot = async (s: Awaited<ReturnType<typeof site>>, values: Record<string, unknown> = {}) => {
    const [row] = await db.insert(schema.adstationSlots).values({
      websiteId: s.website.id, promoterId: s.promoter.id, name: 'Fixture', slotTagId: `cf-slot-${randomUUID()}`, slotType: 'network',
      format: 'banner', lifecycleStatus: 'testing', installationStatus: 'verified', isActive: true, ...values,
    }).returning();
    return row.id as string;
  };
  const state = async (id: string) => (await rows('select lifecycle_status from adstation_slots where id=$1', [id]))[0].lifecycle_status;
  const policy = async (id: string) => (await rows('select policy_status, policy_revision, review_note from ads_promoter_websites where id=$1', [id]))[0];

  beforeAll(async () => {
    const url = new URL(process.env.PLAN0201_PG_URL!);
    if (url.hostname !== '127.0.0.1' || url.port !== '25461' || url.pathname !== '/plan0009_test' || url.username !== 'plan0009test') throw Error('Refusing non-disposable database');
    pool = new Pool({ connectionString: url.href, max: 8 });
    db = drizzle(pool, { schema });
    operations = new AdsOperationsService(db);
    promoters = new PromotersService(db);
    staff = await user();
  });
  afterAll(async () => { await pool?.end(); });

  test('approval turns on only installed slots that were waiting', async () => {
    const s = await site(), other = await site();
    const waiting = await slot(s), shared = await slot(s, { slotType: 'hybrid' });
    const left: Record<string, string> = {
      paused: await slot(s, { lifecycleStatus: 'paused', isActive: false }),
      suspended: await slot(s, { lifecycleStatus: 'suspended', isActive: false }),
      testing: await slot(s, { installationStatus: 'missing' }),
      installation_pending: await slot(s, { lifecycleStatus: 'installation_pending', installationStatus: 'unchecked' }),
    };
    const refused = await slot(s, { slotType: 'direct', manualReviewStatus: 'rejected' });
    const retired = await slot(s, { retiredAt: new Date() });
    const elsewhere = await slot(other);

    await operations.reviewWebsitePolicy(s.website.id, 'approved', undefined, staff, 1);
    expect([await state(waiting), await state(shared)]).toEqual(['active', 'active']);
    for (const [expected, id] of Object.entries(left)) expect(await state(id)).toBe(expected);
    expect([await state(refused), await state(retired), await state(elsewhere)]).toEqual(['testing', 'testing', 'testing']);

    const history = () => rows("select entity_id, from_state, to_state, actor_id from ads_supply_state_history where entity_type='slot' and entity_id=any($1::uuid[])", [[waiting, shared]]);
    expect(await history()).toHaveLength(2);
    expect((await history())[0]).toMatchObject({ from_state: 'testing', to_state: 'active', actor_id: staff });
    await operations.reviewWebsitePolicy(s.website.id, 'approved', undefined, staff);
    expect(await history()).toHaveLength(2);
  });

  test('a refused approval changes no slot', async () => {
    const s = await site({ verificationStatus: 'failed' }), id = await slot(s);
    await expect(operations.reviewWebsitePolicy(s.website.id, 'approved', undefined, staff)).rejects.toThrow(/ownership is verified/);
    const stale = await site(), staleSlot = await slot(stale);
    await expect(operations.reviewWebsitePolicy(stale.website.id, 'approved', undefined, staff, 9)).rejects.toThrow(/changed/);
    expect([await state(id), await state(staleSlot)]).toEqual(['testing', 'testing']);
  });

  test('approval and an installation check at the same moment never deadlock or leave the slot in testing', async () => {
    for (let i = 0; i < 8; i++) {
      const s = await site(), id = await slot(s), tag = (await rows('select slot_tag_id from adstation_slots where id=$1', [id]))[0].slot_tag_id;
      const [serve] = await db.insert(schema.adsServes).values({ promoterId: s.promoter.id, websiteId: s.website.id, slotId: id, slotHandle: tag, inventoryClass: 'house', billingPriceNanos: '0', financialEligibility: 'invalid' }).returning();
      await db.insert(schema.adsInteractions).values({ serveId: serve.id, slotId: id, websiteId: s.website.id, promoterId: s.promoter.id, type: 'render', isValid: true });
      await Promise.all([operations.adminCheckSlotInstallation(id), operations.reviewWebsitePolicy(s.website.id, 'approved', undefined, staff)]);
      expect(await state(id)).toBe('active');
    }
  });

  test('a rejected website can ask again; approved, suspended and other owners cannot', async () => {
    const s = await site();
    await operations.reviewWebsitePolicy(s.website.id, 'rejected', 'Not enough content', staff);
    expect(await policy(s.website.id)).toMatchObject({ policy_status: 'rejected', review_note: 'Not enough content' });
    await expect(promoters.submitWebsiteForReview((await site()).promoter.id, s.website.id)).rejects.toThrow('Website not found');
    await promoters.submitWebsiteForReview(s.promoter.id, s.website.id);
    const asked = await policy(s.website.id);
    expect(asked.policy_status).toBe('pending_approval');
    await promoters.submitWebsiteForReview(s.promoter.id, s.website.id);
    expect(await policy(s.website.id)).toEqual(asked);

    await operations.reviewWebsitePolicy(s.website.id, 'approved', undefined, staff);
    await expect(promoters.submitWebsiteForReview(s.promoter.id, s.website.id)).rejects.toThrow(/already approved/);
    expect((await policy(s.website.id)).policy_status).toBe('approved');
    await operations.reviewWebsitePolicy(s.website.id, 'suspended', 'Policy problem', staff);
    await expect(promoters.submitWebsiteForReview(s.promoter.id, s.website.id)).rejects.toThrow(/Suspended/);
  });

  test('slot changes need a reason only when they stop ads', async () => {
    const s = await site({ policyStatus: 'approved' }), id = await slot(s, { lifecycleStatus: 'active' });
    for (const target of ['paused', 'suspended'] as const) await expect(operations.adminUpdateSlotLifecycle(id, target, ' ', staff)).rejects.toThrow(/reason/);
    expect(await state(id)).toBe('active');
    await operations.adminUpdateSlotLifecycle(id, 'paused', 'Owner asked', staff);
    await operations.adminUpdateSlotLifecycle(id, 'active', undefined, staff);
    expect(await state(id)).toBe('active');
    expect((await rows("select reason from ads_supply_state_history where entity_id=$1 order by created_at", [id])).map(r => r.reason)).toEqual(['Owner asked', 'Slot set to active']);
  });

  test('auction logs can be found by campaign, and In Review counts submitted campaigns', async () => {
    const advertiserId = await user(), submitted = randomUUID();
    const campaign = async (values: Record<string, unknown>) => (await db.insert(schema.adsCampaigns).values({
      advertiserId, title: 'Fixture', budgetUsdCents: 1000, remainingBudgetUsdCents: 1000, ...values }).returning())[0].id as string;
    const waiting = await campaign({ status: 'paused', moderationStatus: 'pending_primary_review', currentSubmissionId: submitted });
    await campaign({ status: 'paused', moderationStatus: 'pending_manager_approval', currentSubmissionId: randomUUID() });
    await campaign({ status: 'draft', moderationStatus: 'draft' });
    await campaign({ status: 'trash', moderationStatus: 'pending_primary_review', currentSubmissionId: randomUUID() });
    const metrics: any = await new AdminPlatformMetricsService(db).getOverview();
    expect(metrics.campaigns.underReview).toBe(2);

    for (const winnerCampaignId of [waiting, null]) await db.insert(schema.adsAuctionDecisions).values({ requestId: randomUUID(), slotTagId: 'cf-slot-fixture', inventoryClass: 'paid', tieSeed: 'fixture', recordHash: 'a'.repeat(64), winnerCampaignId } as any);
    const found = await operations.listAuctionDecisions({ search: waiting });
    expect(found.items.map((item: any) => item.winnerCampaignId)).toEqual([waiting]);
  });
});
