import { randomUUID } from 'crypto';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { eq } from 'drizzle-orm';
import * as schema from '@crimfig/database/schema';
import { AdsOperationsService } from '../../../api/ads-api/src/modules/ads-operations/ads-operations.service';
import { AdminPerformanceController } from '../../../api/ads-api/src/modules/delivery/admin-performance.controller';
import { PublisherSlotsService } from '../../../api/ads-api/src/modules/publisher-inventory/publisher-slots.service';

const run = process.env.PLAN0207_PG_URL ? describe : describe.skip;

/** Real migrations and real services on a temporary local database with made-up accounts. */
run('PLAN-0207 admin ad slot page on PostgreSQL', () => {
  let pool: Pool, db: any, operations: AdsOperationsService, reports: AdminPerformanceController;
  const user = async () => {
    const id = randomUUID();
    await pool.query("insert into users(id,email,status) values($1,$2,'ACTIVE')", [id, `${id}@example.test`]);
    return id;
  };
  const fixture = async (site: Record<string, unknown> = {}, slotValues: Record<string, unknown> = {}) => {
    const userId = await user();
    const [promoter] = await db.insert(schema.adsPromoters).values({ userId, type: 'WEBSITE', displayName: 'Made-up Owner' }).returning();
    const domain = `${randomUUID()}.example.test`;
    const [website] = await db.insert(schema.adsPromoterWebsites).values({
      promoterId: promoter.id, domain, url: `https://${domain}`, verificationToken: randomUUID(), verificationMethod: 'dns_txt',
      verificationStatus: 'verified', verificationExpiresAt: new Date(Date.now() + 86400000), policyStatus: 'approved', ...site,
    }).returning();
    const [slot] = await db.insert(schema.adstationSlots).values({
      websiteId: website.id, promoterId: promoter.id, name: 'Header', slotTagId: `cf-slot-${randomUUID()}`, slotType: 'network',
      format: 'banner', lifecycleStatus: 'active', installationStatus: 'verified', isActive: true, ...slotValues,
    }).returning();
    return { userId, promoter, website, slot };
  };
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  const serve = async (f: Fixture, values: Record<string, unknown>, events: string[] = []) => {
    const [row] = await db.insert(schema.adsServes).values({ promoterId: f.promoter.id, websiteId: f.website.id, slotId: f.slot.id, slotHandle: f.slot.slotTagId,
      inventoryClass: 'house', billingPriceNanos: 0n, financialEligibility: 'invalid', ...values }).returning();
    for (const type of events) await db.insert(schema.adsInteractions).values({ serveId: row.id, slotId: f.slot.id, websiteId: f.website.id, promoterId: f.promoter.id, type, isValid: true, measurable: true });
  };
  const houseAd = async (title: string) => (await db.insert(schema.adsHouseCreatives).values({ title, headline: title, bodyText: 'Body', destinationUrl: 'https://example.test' }).returning())[0];
  const paidAd = async () => {
    const [campaign] = await db.insert(schema.adsCampaigns).values({ advertiserId: await user(), title: 'Paid campaign', budgetUsdCents: 1000, remainingBudgetUsdCents: 1000 }).returning();
    const [stack] = await db.insert(schema.adsCreativeStacks).values({ campaignId: campaign.id, name: 'Main', position: 0 }).returning();
    const [creative] = await db.insert(schema.adsCreatives).values({ campaignId: campaign.id, adStackId: stack.id, headline: 'Paid headline', destinationUrl: 'https://example.test' }).returning();
    return { campaign, creative };
  };
  const slotRow = async (id: string) => (await pool.query('select * from adstation_slots where id=$1', [id])).rows[0];
  const report = async (f: Fixture, query: Record<string, string> = {}) => (await reports.slot(f.slot.id, query)).data as any;

  beforeAll(async () => {
    const url = new URL(process.env.PLAN0207_PG_URL!);
    if (url.hostname !== '127.0.0.1' || url.port !== '25467' || url.pathname !== '/plan0009_test' || url.username !== 'plan0009test') throw Error('Refusing non-disposable database');
    pool = new Pool({ connectionString: url.href, max: 8 });
    db = drizzle(pool, { schema });
    operations = new AdsOperationsService(db);
    reports = new AdminPerformanceController(db);
  });
  afterAll(async () => { await pool?.end(); });

  test('the report names the website and owner of the slot, whatever the link says', async () => {
    const other = await fixture({ policyStatus: 'approved' });
    for (const [policyStatus, status] of [['approved', 'eligible'], ['rejected', 'blocked'], ['pending_approval', 'pending']]) {
      const f = await fixture({ policyStatus });
      for (const query of [{}, { websiteId: other.website.id }] as Record<string, string>[]) {
        const data = await report(f, query);
        expect(data.subject.websiteId).toMatchObject({ id: f.website.id, label: f.website.domain, policyStatus, verificationStatus: 'verified', isSuspended: false });
        expect(data.subject.promoterId).toMatchObject({ id: f.promoter.id, name: 'Made-up Owner' });
        expect(data.subject.slotId).toMatchObject({ slotType: 'network', manualReviewStatus: 'not_submitted', retiredAt: null });
        const gates = Object.fromEntries(data.readiness.gates.map((gate: any) => [gate.gateCode, gate.status]));
        expect(gates).toMatchObject({ WEBSITE_OWNERSHIP: 'eligible', WEBSITE_SUITABILITY: status, SLOT_ACTIVE: 'eligible' });
      }
    }
    await expect(reports.slot(randomUUID(), {})).rejects.toThrow('Reporting object not found');
  });

  test('the table lists house, paid and sponsor ads shown on this slot, and nothing else', async () => {
    const f = await fixture({}, { slotType: 'hybrid' }), other = await fixture();
    const shown = await houseAd('Shown house ad'), elsewhere = await houseAd('Shown elsewhere'), paid = await paidAd();
    await houseAd('Never shown');
    await serve(f, { houseCreativeId: shown.id }, ['render', 'impression']);
    await serve(f, { houseCreativeId: shown.id });
    await serve(f, { houseCreativeId: null }, ['render']);
    await serve(f, { inventoryClass: 'paid', campaignId: paid.campaign.id, creativeId: paid.creative.id }, ['render', 'impression', 'viewable_impression', 'click']);
    await serve(other, { houseCreativeId: elsewhere.id }, ['render', 'impression']);
    const [deal] = await db.insert(schema.adstationDirectCampaigns).values({ promoterId: f.promoter.id, websiteId: f.website.id, clientName: 'Sponsor', campaignTitle: 'Sponsor ad', destinationUrl: 'https://example.test' }).returning();
    const event = (key: string, eventType: string, slotId = f.slot.id) => db.insert(schema.adstationAdEvents).values({ directCampaignId: deal.id, slotId, websiteId: f.website.id, eventType, idempotencyKey: key });
    await event('direct:a:impression', 'impression'); await event('direct:a:viewable_impression', 'viewable_impression'); await event('direct:a:click', 'click');
    await event('direct:b:impression', 'impression');
    await event('owner-reported', 'impression');
    await event('direct:c:impression', 'impression', other.slot.id);

    const data = await report(f);
    const rows = Object.fromEntries(data.items.map((row: any) => [row.label ?? 'none', row]));
    expect(Object.keys(rows).sort()).toEqual(['Paid headline', 'Shown house ad', 'Sponsor ad', 'none']);
    expect(rows['Shown house ad']).toMatchObject({ inventoryClass: 'house', serves: 2, renders: 1, impressions: 1, clicks: 0 });
    expect(rows['Paid headline']).toMatchObject({ inventoryClass: 'paid', campaignId: paid.campaign.id, serves: 1, impressions: 1, viewable: 1, clicks: 1, ctr: 100 });
    expect(rows['Sponsor ad']).toMatchObject({ inventoryClass: 'direct', serves: 0, impressions: 2, viewable: 1, clicks: 1, ctr: 50 });
    expect(data.total).toBe(4);
    expect(data.summary).toMatchObject({ serves: 4, renders: 3, impressions: 4, viewable: 2, clicks: 2, ctr: 50 });
    expect(data.series).toHaveLength(1);
    expect(data.series[0]).toMatchObject({ impressions: 4, clicks: 2 });

    expect((await report(f, { inventory: 'direct' })).items.map((row: any) => row.label)).toEqual(['Sponsor ad']);
    expect((await report(f, { inventory: 'paid' })).items.map((row: any) => row.label)).toEqual(['Paid headline']);
    const second = await report(f, { limit: '3', page: '2' });
    expect([second.items.length, second.total]).toEqual([1, 4]);
    const quiet = await report(await fixture());
    expect([quiet.items, quiet.total, quiet.summary.serves, quiet.summary.ctr]).toEqual([[], 0, 0, null]);
  });

  test('an admin check on a quiet slot changes nothing; one with ad views marks it installed', async () => {
    const quiet = [await fixture(), await fixture({}, { lifecycleStatus: 'testing', installationStatus: 'unchecked' }),
      await fixture({}, { isConsiderationSlot: true, isConsiderationVerified: true })];
    const requested = await fixture();
    await serve(requested, {});
    for (const f of [...quiet, requested]) {
      const before = await slotRow(f.slot.id);
      const result = await operations.adminCheckSlotInstallation(f.slot.id);
      expect(result).toMatchObject({ isInstalled: false, changed: false, installationStatus: before.installation_status, lifecycleStatus: before.lifecycle_status });
      expect(await slotRow(f.slot.id)).toEqual(before);
    }
    const seen = await fixture({}, { lifecycleStatus: 'testing', installationStatus: 'unchecked' });
    await serve(seen, {}, ['render']);
    expect(await operations.adminCheckSlotInstallation(seen.slot.id)).toMatchObject({ isInstalled: true, changed: true, installationStatus: 'verified', lifecycleStatus: 'active' });
    expect(await slotRow(seen.slot.id)).toMatchObject({ installation_status: 'verified', lifecycle_status: 'active' });
    const retired = await fixture({}, { retiredAt: new Date(), lifecycleStatus: 'disabled' });
    await expect(operations.adminCheckSlotInstallation(retired.slot.id)).rejects.toThrow(/retired/i);
  });

  test("the owner's own check on a quiet installed slot changes nothing", async () => {
    const owner = new PublisherSlotsService(db);
    const quiet = [await fixture(), await fixture({}, { slotType: 'hybrid' }), await fixture({ policyStatus: 'pending_approval' }, { lifecycleStatus: 'testing' }),
      await fixture({}, { isConsiderationSlot: true, isConsiderationVerified: true })];
    const old = await fixture(), requested = await fixture();
    await serve(old, { servedAt: new Date(Date.now() - 3 * 86400000) });
    await serve(requested, {});
    for (const f of [...quiet, old, requested]) {
      const before = await slotRow(f.slot.id);
      const result = await owner.checkSlotInstallation(f.promoter.id, f.slot.id);
      expect(result).toMatchObject({ isInstalled: false, changed: false, installationStatus: 'verified', lifecycleStatus: before.lifecycle_status });
      expect(await slotRow(f.slot.id)).toEqual(before);
    }
  });

  test("the owner's own check says when the code was never found, and marks it installed once an ad is seen", async () => {
    const owner = new PublisherSlotsService(db);
    const f = await fixture({}, { lifecycleStatus: 'installation_pending', installationStatus: 'unchecked', isConsiderationSlot: true });
    for (let check = 0; check < 2; check++) {
      const result = await owner.checkSlotInstallation(f.promoter.id, f.slot.id);
      expect(result).toMatchObject({ isInstalled: false, changed: true, installationStatus: 'missing', lifecycleStatus: 'testing' });
      expect(result.diagnostic).toContain('No ad requests received yet');
      expect(await slotRow(f.slot.id)).toMatchObject({ installation_status: 'missing', lifecycle_status: 'testing', is_consideration_verified: false });
    }
    await serve(f, {}, ['render']);
    expect(await owner.checkSlotInstallation(f.promoter.id, f.slot.id)).toMatchObject({ isInstalled: true, changed: true, installationStatus: 'verified', lifecycleStatus: 'active' });
    expect(await slotRow(f.slot.id)).toMatchObject({ installation_status: 'verified', lifecycle_status: 'active', is_consideration_verified: true });
    const other = await fixture();
    await expect(owner.checkSlotInstallation(other.promoter.id, f.slot.id)).rejects.toThrow(/not found or unauthorized/);
  });

  test('staff get exactly the code the owner gets, and reading it changes nothing', async () => {
    const f = await fixture(), before = await slotRow(f.slot.id);
    const staff: any = await operations.adminGetSlotEmbed(f.slot.id);
    const owner: any = await new PublisherSlotsService(db).getSlotEmbedInstructions(f.promoter.id, f.slot.id);
    for (const key of ['htmlSnippet', 'sdkSnippet', 'slotSnippet', 'nextJsSnippet', 'consentInstructions', 'slotTagId', 'domain']) expect(staff[key]).toEqual(owner[key]);
    expect(staff).toMatchObject({ ownershipVerified: true, retired: false });
    expect(await slotRow(f.slot.id)).toEqual(before);

    const unverified = await fixture({ verificationStatus: 'failed', verificationExpiresAt: null });
    const moved = await fixture();
    await db.update(schema.adsPromoterWebsites).set({ promoterId: f.promoter.id }).where(eq(schema.adsPromoterWebsites.id, moved.website.id));
    const retired = await fixture({}, { retiredAt: new Date(), lifecycleStatus: 'disabled' });
    expect(await operations.adminGetSlotEmbed(unverified.slot.id)).toMatchObject({ ownershipVerified: false });
    expect(await operations.adminGetSlotEmbed(moved.slot.id)).toMatchObject({ ownershipVerified: false });
    expect(await operations.adminGetSlotEmbed(retired.slot.id)).toMatchObject({ retired: true });
    await expect(operations.adminGetSlotEmbed(randomUUID())).rejects.toThrow('not found');
    await expect(new PublisherSlotsService(db).getSlotEmbedInstructions(f.promoter.id, retired.slot.id)).rejects.toThrow(/not found or unauthorized/);
  });
});
