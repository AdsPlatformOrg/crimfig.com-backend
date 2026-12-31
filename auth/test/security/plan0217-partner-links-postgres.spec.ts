import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { ValidationPipe } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '@crimfig/database/schema';
import { DashboardAuthModule } from '../../../shared/src/security/access-token.guard';
import { configureAdsApi } from '../../../api/ads-api/src/contracts/api-configuration';
import { DATABASE_TOKEN } from '../../../api/ads-api/src/modules/database/database.module';
import { AdsAccessGuard } from '../../../api/ads-api/src/modules/security/ads-access.guard';
import { AdsStaffGrants } from '../../../api/ads-api/src/modules/security/ads-staff-grants';
import { PartnerLinksModule } from '../../../api/ads-api/src/local-only/partner-links/partner-links.module';
import { ageInNigeria, approvedPage } from '../../../api/ads-api/src/local-only/partner-links/partner-links.service';

describe('PLAN-0217 partner link rules', () => {
  it('works out age on the Nigerian date', () => {
    const now = new Date('2026-12-31T23:30:00Z'); // Already 1 January in Lagos.
    expect(ageInNigeria('2009-01-01', now)).toBe(18);
    expect(ageInNigeria('2009-01-02', now)).toBe(17);
    expect(ageInNigeria('2009-02-30', now)).toBeNull();
    expect(ageInNigeria('01/01/2000', now)).toBeNull();
  });
  it('opens ordinary web addresses only', () => {
    expect(approvedPage('https://shop.example.test/a')).toBe('https://shop.example.test/a');
    for (const bad of ['javascript:alert(1)', 'https://user:pass@shop.example.test', '//shop.example.test', '', null]) expect(approvedPage(bad)).toBeNull();
  });
});

const url = process.env.PLAN0217_PG_URL;
/** Real tables, routes and sign-in checks on a temporary local database with made-up accounts. */
(url ? describe : describe.skip)('PLAN-0217 partner links on PostgreSQL', () => {
  const secret = 'test-only-partner-links-secret', previous = process.env.JWT_ACCESS_SECRET, jwt = new JwtService({ secret });
  let pool: Pool, db: any, app: INestApplication, base: string;
  const rows = async (query: string, values: unknown[] = []) => (await pool.query(query, values)).rows;
  const user = async () => {
    const id = randomUUID();
    await pool.query("INSERT INTO users(id, email, status) VALUES ($1, $2, 'ACTIVE')", [id, `${id}@example.test`]);
    return id;
  };
  const call = async (person: string | null, method: string, path: string, body?: unknown) => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (person) headers.Authorization = `Bearer ${jwt.sign({ sub: person, email: 'a@example.test', type: 'access' }, { expiresIn: '5m' })}`;
    const response = await fetch(`${base}/api/v1/partner-links/${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const json: any = await response.json();
    return { status: response.status, data: json.data, message: json.message };
  };
  const open = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(base + path, { redirect: 'manual', headers: { 'User-Agent': 'Mozilla/5.0 Chrome/131' }, ...init });
    return { status: response.status, to: response.headers.get('location'), cache: response.headers.get('cache-control') };
  };
  const campaign = async (advertiserId: string, page = `https://shop.example.test/${randomUUID()}`) => {
    const approval = randomUUID();
    const [saved] = await db.insert(schema.adsCampaigns).values({ advertiserId, title: 'Made-up shoes', budgetUsdCents: 5000, remainingBudgetUsdCents: 5000,
      status: 'active', moderationStatus: 'approved', currentSubmissionId: approval, approvedSubmissionId: approval, approvedRevision: 1 }).returning();
    const [stack] = await db.insert(schema.adsCreativeStacks).values({ campaignId: saved.id, name: 'Stack', position: 1 }).returning();
    const ad = async (destinationUrl: string, reviewStatus: 'approved' | 'pending' = 'approved') =>
      (await db.insert(schema.adsCreatives).values({ campaignId: saved.id, adStackId: stack.id, destinationUrl, reviewStatus }).returning())[0].id as string;
    return { id: saved.id as string, page, ad, creativeId: await ad(page) };
  };
  const offer = (creativeId: string, changes = {}) => ({ creativeId, conversionType: 'sale', commissionUsdCents: 500, active: true, ...changes });
  const details = (changes = {}) => ({ dateOfBirth: '1995-05-05', country: 'NG', testId: 'TEST-PASS', promisesLabels: true, ...changes });
  /** An advertiser with a running offer, and a partner who has a link to it. */
  const shared = async () => {
    const advertiser = await user(), partner = await user(), c = await campaign(advertiser);
    expect((await call(advertiser, 'PUT', `campaigns/${c.id}/offer`, offer(c.creativeId))).status).toBe(200);
    expect((await call(partner, 'POST', 'me', details())).data).toEqual({ idCheck: 'passed' });
    const item = (await call(partner, 'GET', 'offers')).data.find((o: any) => o.page === c.page);
    const made = await call(partner, 'POST', `offers/${item.id}/link`);
    return { advertiser, partner, c, offerId: item.id as string, path: made.data.link.path as string };
  };

  beforeAll(async () => {
    if (!['127.0.0.1', 'localhost'].includes(new URL(url!).hostname)) throw new Error('A local database is required');
    process.env.JWT_ACCESS_SECRET = secret;
    pool = new Pool({ connectionString: url, max: 10 });
    db = drizzle(pool, { schema });
    const module = await Test.createTestingModule({ imports: [DashboardAuthModule, PartnerLinksModule], providers: [AdsStaffGrants, { provide: APP_GUARD, useClass: AdsAccessGuard }] })
      .useMocker(token => token === DATABASE_TOKEN ? db : undefined).compile();
    app = module.createNestApplication({ logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true, transformOptions: { enableImplicitConversion: true } }));
    configureAdsApi(app);
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
  });
  afterAll(async () => {
    await app?.close(); await pool?.end();
    if (previous === undefined) delete process.env.JWT_ACCESS_SECRET; else process.env.JWT_ACCESS_SECRET = previous;
  });

  it('needs a sign-in for everything except opening a link', async () => {
    const id = randomUUID();
    for (const [method, path] of [['GET', 'campaigns'], ['PUT', `campaigns/${id}/offer`], ['GET', 'me'], ['POST', 'me'], ['GET', 'offers'], ['POST', `offers/${id}/link`]])
      expect((await call(null, method, path)).status).toBe(401);
  });

  it('only the owner of an approved, running campaign can offer commission, and only on its approved pages', async () => {
    const owner = await user(), stranger = await user(), c = await campaign(owner), other = await campaign(owner);
    const path = `campaigns/${c.id}/offer`;
    expect((await call(stranger, 'PUT', path, offer(c.creativeId))).status).toBe(404);
    for (const creativeId of [other.creativeId, await c.ad('https://shop.example.test/waiting', 'pending'), await c.ad('javascript:alert(1)'), randomUUID()])
      expect((await call(owner, 'PUT', path, offer(creativeId))).status).toBe(400);
    for (const bad of [{ commissionUsdCents: 0 }, { commissionUsdCents: 1.5 }, { commissionUsdCents: -5 }, { conversionType: 'click' }, { page: 'https://evil.example.test' }])
      expect((await call(owner, 'PUT', path, offer(c.creativeId, bad))).status).toBe(400);
    for (const change of ["status='paused'", "moderation_status='rejected'", 'content_revision=2', 'submission_intent_id=gen_random_uuid()']) {
      const d = await campaign(owner);
      await pool.query(`UPDATE ads_campaigns SET ${change} WHERE id=$1`, [d.id]);
      expect((await call(owner, 'PUT', `campaigns/${d.id}/offer`, offer(d.creativeId))).status).toBe(409);
    }
    expect(await rows('SELECT o.id FROM partner_links.offers o JOIN ads_campaigns c ON c.id=o.campaign_id WHERE c.advertiser_id=$1', [owner])).toEqual([]);

    const saved = await call(owner, 'PUT', path, offer(c.creativeId));
    expect(saved.data).toMatchObject({ id: c.id, running: true, offer: { commissionUsdCents: 500, active: true, partners: 0 } });
    expect(saved.data.pages).toEqual([{ creativeId: c.creativeId, url: c.page }]);
    await call(owner, 'PUT', path, offer(c.creativeId, { commissionUsdCents: 700, conversionType: 'signup' }));
    expect(await rows('SELECT commission_usd_cents, conversion_type FROM partner_links.offers WHERE campaign_id=$1', [c.id])).toEqual([{ commission_usd_cents: 700, conversion_type: 'signup' }]);
    expect((await call(stranger, 'GET', 'campaigns')).data).toEqual([]);
  });

  it('checks a partner with made-up IDs only, and keeps no birth date or ID number', async () => {
    const person = await user();
    expect((await call(person, 'GET', 'me')).data).toEqual({ idCheck: 'not_started' });
    const today = new Date(), young = `${today.getUTCFullYear() - 17}-01-01`;
    for (const [bad, status] of [[{ testId: '12345678901' }, 400], [{ country: 'GH' }, 400], [{ dateOfBirth: '1995-02-30' }, 400], [{ promisesLabels: false }, 400], [{ dateOfBirth: young }, 403]] as const)
      expect((await call(person, 'POST', 'me', details(bad))).status).toBe(status);
    expect(await rows('SELECT 1 FROM partner_links.partners WHERE user_id=$1', [person])).toEqual([]);
    expect((await call(person, 'POST', 'me', details({ testId: 'TEST-FAIL' }))).data).toEqual({ idCheck: 'failed' });
    expect((await call(person, 'GET', 'offers')).status).toBe(403);
    expect((await call(person, 'POST', `offers/${randomUUID()}/link`)).status).toBe(403);
    expect((await call(person, 'POST', 'me', details())).data).toEqual({ idCheck: 'passed' });
    expect((await call(person, 'POST', 'me', details({ testId: 'TEST-FAIL' }))).data).toEqual({ idCheck: 'passed' });
    expect(JSON.stringify(await rows('SELECT * FROM partner_links.partners WHERE user_id=$1', [person]))).not.toMatch(/1995|TEST-/);
  });

  it('gives one link per partner, even when asked many times at once, and never for your own campaign', async () => {
    const { advertiser, partner, offerId, path } = await shared();
    const again = await Promise.all(Array.from({ length: 6 }, () => call(partner, 'POST', `offers/${offerId}/link`)));
    expect(new Set(again.map(result => result.data.link.path))).toEqual(new Set([path]));
    expect(await rows('SELECT 1 FROM partner_links.links WHERE offer_id=$1', [offerId])).toHaveLength(1);
    await call(advertiser, 'POST', 'me', details());
    expect((await call(advertiser, 'GET', 'offers')).data.some((o: any) => o.id === offerId)).toBe(false);
    expect((await call(advertiser, 'POST', `offers/${offerId}/link`)).status).toBe(403);
    expect(Object.keys((await call(partner, 'GET', 'offers')).data[0]).sort())
      .toEqual(['available', 'commissionUsdCents', 'conversionType', 'id', 'link', 'page', 'title']);
  });

  it('opens the approved page and nothing else, and counts people apart from previews', async () => {
    const { c, partner, offerId, path } = await shared();
    const other = 'https://evil.example.test/';
    for (const extra of ['', `?url=${other}`, `?to=${encodeURIComponent(other)}&redirect=${other}&next=//evil.example.test`])
      expect(await open(path + extra)).toEqual({ status: 302, to: c.page, cache: 'no-store' });
    await open(path, { headers: { 'User-Agent': 'Googlebot/2.1' } });
    await open(path, { method: 'HEAD' });
    expect((await call(partner, 'GET', 'offers')).data.find((o: any) => o.id === offerId).link.openings).toBe(3);
    expect(await rows('SELECT automated, count(*)::int n FROM partner_links.openings v JOIN partner_links.links l ON l.id=v.link_id WHERE l.offer_id=$1 GROUP BY 1 ORDER BY 1', [offerId]))
      .toEqual([{ automated: false, n: 3 }, { automated: true, n: 2 }]);
    for (const wrong of ['A'.repeat(22), 'short', encodeURIComponent(other), '%27%20OR%201=1--'])
      expect((await open(`/api/v1/partner-links/open/${wrong}`)).status).toBe(404);
  });

  it.each([
    ['the advertiser stops the offer', "UPDATE partner_links.offers SET active=false WHERE campaign_id=$1"],
    ['the campaign is paused', "UPDATE ads_campaigns SET status='paused' WHERE id=$1"],
    ['the campaign goes back to review', 'UPDATE ads_campaigns SET content_revision=2 WHERE id=$1'],
    ['the ad loses its approval', "UPDATE ads_creatives SET review_status='pending' WHERE campaign_id=$1"],
    ['the partner is suspended', "UPDATE users SET status='SUSPENDED' WHERE id=(SELECT l.partner_id FROM partner_links.links l JOIN partner_links.offers o ON o.id=l.offer_id WHERE o.campaign_id=$1)"],
  ])('a link stops working when %s', async (_name, change) => {
    const { c, path } = await shared();
    expect((await open(path)).status).toBe(302);
    await pool.query(change, [c.id]);
    expect(await open(path)).toMatchObject({ status: 404, to: null });
  });

  it('an advertiser can stop an offer after the campaign is paused, and the partner sees it stopped', async () => {
    const { advertiser, partner, c, offerId } = await shared();
    await pool.query("UPDATE ads_campaigns SET status='paused' WHERE id=$1", [c.id]);
    expect((await call(advertiser, 'PUT', `campaigns/${c.id}/offer`, offer(c.creativeId, { active: false }))).data.offer.active).toBe(false);
    expect((await call(partner, 'GET', 'offers')).data.find((o: any) => o.id === offerId).available).toBe(false);
    expect((await call(partner, 'POST', `offers/${offerId}/link`)).status).toBe(409);
  });

  it('changes no campaign budget, wallet or ad record', async () => {
    const { c, path } = await shared();
    await open(path);
    expect(await rows('SELECT remaining_budget_usd_cents::int n FROM ads_campaigns WHERE id=$1', [c.id])).toEqual([{ n: 5000 }]);
    for (const table of ['ads_interactions', 'ads_placements', 'billing_transactions'])
      expect(await rows(`SELECT count(*)::int n FROM ${table}`)).toEqual([{ n: 0 }]);
  });
});
