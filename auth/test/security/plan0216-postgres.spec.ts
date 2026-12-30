import { randomUUID } from 'crypto';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '@crimfig/database/schema';
import { AdsOperationsService } from '../../../api/ads-api/src/modules/ads-operations/ads-operations.service';
import { confirmInstalledSlots } from '../../../api/ads-api/src/modules/publisher-inventory/confirm-installed-slots';
import { PublisherSlotsService } from '../../../api/ads-api/src/modules/publisher-inventory/publisher-slots.service';

const run = process.env.PLAN0216_PG_URL ? describe : describe.skip;

/** Real migrations and real services on a temporary local database with made-up accounts. */
run('PLAN-0216 slots confirm themselves on PostgreSQL', () => {
  let pool: Pool, db: any, operations: AdsOperationsService, slots: PublisherSlotsService, staff: string;
  const rows = async (query: string, params: any[] = []) => (await pool.query(query, params)).rows;
  const user = async () => {
    const id = randomUUID();
    await pool.query("insert into users(id,email,status) values($1,$2,'ACTIVE')", [id, `${id}@example.test`]);
    return id;
  };
  const site = async (values: Record<string, unknown> = {}, owner: Record<string, unknown> = {}) => {
    const [promoter] = await db.insert(schema.adsPromoters).values({ userId: await user(), type: 'WEBSITE', ...owner }).returning();
    const domain = `${randomUUID()}.example.test`;
    const [website] = await db.insert(schema.adsPromoterWebsites).values({
      promoterId: promoter.id, domain, url: `https://${domain}`, verificationToken: randomUUID(), verificationMethod: 'dns_txt',
      verificationStatus: 'verified', verificationExpiresAt: new Date(Date.now() + 86400000), policyStatus: 'approved', ...values,
    }).returning();
    return { promoter, website };
  };
  type Site = Awaited<ReturnType<typeof site>>;
  const slot = async (s: Site, values: Record<string, unknown> = {}) => (await db.insert(schema.adstationSlots).values({
    websiteId: s.website.id, promoterId: s.promoter.id, name: 'Fixture', slotTagId: `cf-slot-network-${randomUUID()}`, slotType: 'network',
    format: 'general', lifecycleStatus: 'testing', installationStatus: 'unchecked', isActive: true, ...values,
  }).returning())[0];
  /** The records the real ad service saves for a CrimFig ad that was shown. */
  const shown = async (s: Site, target: any, serve: Record<string, unknown> = {}, view: Record<string, unknown> | null = {}) => {
    const [given] = await db.insert(schema.adsServes).values({ promoterId: s.promoter.id, websiteId: s.website.id, slotId: target.id, slotHandle: target.slotTagId,
      inventoryClass: 'house', billingPriceNanos: 0n, financialEligibility: 'invalid', ...serve }).returning();
    if (view) await db.insert(schema.adsInteractions).values({ serveId: given.id, slotId: target.id, websiteId: s.website.id, promoterId: s.promoter.id, type: 'render',
      isValid: false, invalidReason: 'HOUSE_OR_SHADOW_NON_BILLABLE', financialEligibility: 'invalid', ...view });
    return given.id as string;
  };
  const state = async (target: any) => {
    const [r] = await rows('select installation_status i, lifecycle_status l from adstation_slots where id=$1', [target.id]);
    return `${r.i}/${r.l}`;
  };
  const history = (target: any) => rows("select dimension, from_state, to_state, actor_role from ads_supply_state_history where entity_type='slot' and entity_id=$1 order by dimension", [target.id]);
  const yesterday = () => new Date(Date.now() - 25 * 3600000);

  beforeAll(async () => {
    const url = new URL(process.env.PLAN0216_PG_URL!);
    if (url.hostname !== '127.0.0.1' || url.port !== '25471' || url.pathname !== '/plan0009_test' || url.username !== 'plan0009test') throw Error('Refusing non-disposable database');
    pool = new Pool({ connectionString: url.href, max: 10 });
    db = drizzle(pool, { schema });
    operations = new AdsOperationsService(db);
    slots = new PublisherSlotsService(db);
    staff = await user();
  });
  afterAll(async () => { await pool?.end(); });

  test('views that prove nothing leave the slot as it was', async () => {
    const s = await site(), other = await site();
    const cases: Record<string, any> = {};
    const add = async (name: string, act: (target: any) => Promise<unknown>) => { cases[name] = await slot(s); await act(cases[name]); };
    await add('no ad request', async () => undefined);
    await add('ad given but never shown', t => shown(s, t, {}, null));
    await add('fraud answer', t => shown(s, t, { inventoryClass: 'shadow', deliveryMode: 'shadow', trafficRiskStatus: 'high_risk' }));
    await add('suspicious traffic', t => shown(s, t, { trafficRiskStatus: 'suspicious' }));
    await add('view refused as a robot', t => shown(s, t, {}, { invalidReason: 'BOT_UA' }));
    await add('only a hover', t => shown(s, t, {}, { type: 'hover' }));
    await add('old view', t => shown(s, t, { servedAt: yesterday() }, { createdAt: yesterday() }));
    await add('old ad with a new view', t => shown(s, t, { servedAt: yesterday() }));
    await add('view with no ad behind it', t => shown(s, t, {}, { serveId: randomUUID() }));
    await add('ad given to another website', t => shown(s, t, { websiteId: other.website.id }));
    await add('view from another website', t => shown(s, t, {}, { websiteId: other.website.id }));
    await add('ad given to another slot', t => shown(s, t, { slotHandle: 'cf-slot-network-other' }));
    await confirmInstalledSlots(db);
    for (const [name, target] of Object.entries(cases)) {
      expect([name, await state(target)]).toEqual([name, 'unchecked/testing']);
      expect(await history(target)).toHaveLength(0);
    }
  });

  test('slots, websites and owners that are off are never turned on', async () => {
    const good = await site();
    const refused: [string, Site, Record<string, unknown>][] = [
      ['paused', good, { lifecycleStatus: 'paused', isActive: false }],
      ['suspended', good, { lifecycleStatus: 'suspended', isActive: false }],
      ['disabled', good, { lifecycleStatus: 'disabled', isActive: false }],
      ['draft', good, { lifecycleStatus: 'draft' }],
      ['switched off', good, { isActive: false }],
      ['stopped permanently', good, { retiredAt: new Date() }],
      ['declined website', await site({ policyStatus: 'rejected' }), {}],
      ['website never sent', await site({ policyStatus: 'unverified' }), {}],
      ['suspended website', await site({ isSuspended: true }), {}],
      ['suspended by policy', await site({ policyStatus: 'suspended' }), {}],
      ['removed website', await site({ isActive: false }), {}],
      ['ownership lost', await site({ verificationStatus: 'failed' }), {}],
      ['ownership without a date', await site({ verificationExpiresAt: null }), {}],
      ['suspended owner', await site({}, { isSuspended: true }), {}],
      ['closed owner', await site({}, { isActive: false }), {}],
    ];
    const made: [string, any, string][] = [];
    for (const [name, s, values] of refused) {
      const target = await slot(s, values);
      await shown(s, target);
      made.push([name, target, await state(target)]);
    }
    await confirmInstalledSlots(db);
    for (const [name, target, before] of made) expect([name, await state(target)]).toEqual([name, before]);
  });

  test('a shown ad confirms the slot once, and earlier views stay free', async () => {
    const s = await site(), target = await slot(s, { installationStatus: 'missing' });
    const serve = await shown(s, target);
    const money = () => rows(`select v.inventory_class, v.billing_price_nanos::text price, v.financial_eligibility served, i.financial_eligibility viewed, i.is_valid
      from ads_serves v join ads_interactions i on i.serve_id=v.id where v.id=$1`, [serve]);
    const earnings = () => rows('select count(*)::int n from ads_promoter_earnings where promoter_id=$1', [s.promoter.id]);
    const [moneyBefore, earningsBefore] = [await money(), await earnings()];
    expect(await confirmInstalledSlots(db)).toMatchObject({ confirmed: 1, failed: 0 });
    expect(await state(target)).toBe('verified/active');
    expect(await history(target)).toEqual([
      { dimension: 'installation_status', from_state: 'missing', to_state: 'verified', actor_role: 'system' },
      { dimension: 'lifecycle_status', from_state: 'testing', to_state: 'active', actor_role: 'system' },
    ]);
    expect(await confirmInstalledSlots(db)).toEqual({ found: 0, confirmed: 0, failed: 0 });
    expect(await history(target)).toHaveLength(2);
    expect(await money()).toEqual(moneyBefore);
    expect(await earnings()).toEqual(earningsBefore);
    // The owner had the settings open the whole time and can still save them.
    await slots.managedMutation(s.promoter.id, 'update', target.id, { requestId: randomUUID(), expectedUpdatedAt: target.updatedAt.toISOString(), name: 'New name' });
    expect(await state(target)).toBe('verified/active');
  });

  test('a waiting website keeps the slot in testing until staff approve it', async () => {
    const s = await site({ policyStatus: 'pending_approval' }), target = await slot(s);
    await shown(s, target);
    await confirmInstalledSlots(db);
    expect(await state(target)).toBe('verified/testing');
    await operations.reviewWebsitePolicy(s.website.id, 'approved', undefined, staff);
    expect(await state(target)).toBe('verified/active');
  });

  test('a signed sponsor view counts, an owner-reported one does not', async () => {
    const s = await site();
    const view = async (target: any, key: string) => {
      const [deal] = await db.insert(schema.adstationDirectCampaigns).values({ promoterId: s.promoter.id, websiteId: s.website.id, slotId: target.id,
        clientName: 'Fixture', campaignTitle: 'Fixture', destinationUrl: 'https://example.test', startsAt: new Date(), status: 'active' }).returning();
      await db.insert(schema.adstationAdEvents).values({ promoterId: s.promoter.id, websiteId: s.website.id, slotId: target.id, directCampaignId: deal.id, eventType: 'impression', idempotencyKey: key + randomUUID() });
    };
    const signed = await slot(s, { slotType: 'hybrid' }), reported = await slot(s, { slotType: 'hybrid' });
    await view(signed, 'direct:');
    await view(reported, 'owner:');
    await confirmInstalledSlots(db);
    expect([await state(signed), await state(reported)]).toEqual(['verified/active', 'unchecked/testing']);
  });

  test('one run is limited, and the next run carries on', async () => {
    const s = await site(), made: any[] = [];
    for (let i = 0; i < 3; i++) { made.push(await slot(s)); await shown(s, made[i]); }
    expect((await confirmInstalledSlots(db, 2)).confirmed).toBe(2);
    expect((await confirmInstalledSlots(db, 2)).confirmed).toBe(1);
    for (const target of made) expect(await state(target)).toBe('verified/active');
  });

  test('two servers, the owner and staff at the same moment confirm a slot once', async () => {
    for (let i = 0; i < 8; i++) {
      const s = await site({ policyStatus: 'pending_approval' }), target = await slot(s);
      await shown(s, target);
      const [first, second] = await Promise.all([confirmInstalledSlots(db), confirmInstalledSlots(db),
        slots.checkSlotInstallation(s.promoter.id, target.id), operations.reviewWebsitePolicy(s.website.id, 'approved', undefined, staff)]);
      expect(first.confirmed + second.confirmed).toBeLessThanOrEqual(1);
      expect([first.failed, second.failed]).toEqual([0, 0]);
      expect(await state(target)).toBe('verified/active');
      expect((await history(target)).filter(item => item.dimension === 'installation_status').length).toBeLessThanOrEqual(1);
    }
  });

  test('pausing at the same moment always wins', async () => {
    for (let i = 0; i < 8; i++) {
      const s = await site(), target = await slot(s);
      await shown(s, target);
      await Promise.all([confirmInstalledSlots(db), slots.managedMutation(s.promoter.id, 'update', target.id,
        { requestId: randomUUID(), expectedUpdatedAt: target.updatedAt.toISOString(), lifecycleStatus: 'paused' })]);
      expect((await state(target)).split('/')[1]).toBe('paused');
      await confirmInstalledSlots(db);
      expect((await state(target)).split('/')[1]).toBe('paused');
    }
  });
});
