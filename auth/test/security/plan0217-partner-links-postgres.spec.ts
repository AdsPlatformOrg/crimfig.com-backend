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
import { idFingerprint, openDetails, sealDetails } from '../../../api/ads-api/src/local-only/partner-links/id-details';
import { ageInNigeria, approvedPage, paysForVisits } from '../../../api/ads-api/src/local-only/partner-links/partner-links.service';
import { reportText, signReport } from '../../../api/ads-api/src/local-only/partner-links/results.service';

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
  it('never counts a visit as a conversion', () => {
    for (const bad of ['click', 'Valid clicks', 'page view', 'Website visit']) expect(paysForVisits(bad)).toBe(true);
    for (const good of ['paid order', 'first paid subscription', 'confirmed booking', 'app install', 'review sent']) expect(paysForVisits(good)).toBe(false);
  });
  it('keeps ID details unreadable without the key, and tied to one account', () => {
    const previous = process.env.PARTNER_ID_KEY;
    const details = { fullName: 'Made Up', dateOfBirth: '1995-05-05', idType: 'nin' as const, idNumber: 'TEST-123' };
    try {
      process.env.PARTNER_ID_KEY = 'a'.repeat(64);
      const sealed = sealDetails('one', details);
      expect(openDetails('one', sealed)).toEqual(details);
      expect(sealDetails('one', details)).not.toBe(sealed);
      expect(() => openDetails('two', sealed)).toThrow();
      expect(idFingerprint(details)).toBe(idFingerprint({ idType: 'nin', idNumber: 'test 123' }));
      expect(idFingerprint(details)).not.toBe(idFingerprint({ idType: 'passport', idNumber: 'TEST-123' }));
      process.env.PARTNER_ID_KEY = 'b'.repeat(64);
      expect(() => openDetails('one', sealed)).toThrow();
      for (const missing of ['', 'short']) { process.env.PARTNER_ID_KEY = missing; expect(() => sealDetails('one', details)).toThrow('not set up'); }
    } finally { if (previous === undefined) delete process.env.PARTNER_ID_KEY; else process.env.PARTNER_ID_KEY = previous; }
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
  const role = (id: string, key: string) => pool.query("INSERT INTO platform_user_role_grants(user_id, role_key, scope, state, source) VALUES ($1, $2, 'ads', 'active', 'fixture')", [id, key]);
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
  const offer = (creativeId: string, changes = {}) => ({ creativeId, conversion: 'paid order', commissionUsdCents: 500, dailyLimitUsdCents: 100000, returnDays: 0, sources: ['website'], ...changes });
  const details = (changes = {}) => ({ dateOfBirth: '1995-05-05', country: 'NG', fullName: 'Made Up Person', idType: 'nin', idNumber: `TEST-${randomUUID().slice(0, 13)}`, promisesLabels: true, ...changes });
  let admin: string;
  const waitingFor = async (person: string) => (await rows('SELECT submission_id AS id FROM partner_links.partners WHERE user_id=$1', [person]))[0].id as string;
  const decide = async (person: string, body: unknown = { passed: true }, staff = admin) => {
    const id = await waitingFor(person);
    await call(staff, 'POST', `id-checks/${id}/details`);
    return call(staff, 'POST', `id-checks/${id}/decision`, body);
  };
  const pass = async (person: string) => {
    expect((await call(person, 'POST', 'me', details())).data).toEqual({ idCheck: 'waiting', reason: null });
    expect((await decide(person)).data).toEqual({ idCheck: 'passed' });
  };
  type Key = { offerId: string; key: string };
  /** What an advertiser's server sends. `sign` changes the message after it was signed. */
  const report = async (key: Key, body: Record<string, unknown>, { at = Date.now(), sign = {} as Record<string, unknown> } = {}) => {
    const time = String(Math.floor(at / 1000));
    const response = await fetch(`${base}/api/v1/partner-links/results`, { method: 'POST', body: JSON.stringify({ ...body, ...sign }),
      headers: { 'Content-Type': 'application/json', 'X-CrimFig-Offer': key.offerId, 'X-CrimFig-Time': time, 'X-CrimFig-Signature': signReport(key.key, time, body) } });
    const json: any = await response.json();
    return { status: response.status, result: json.data?.result, message: json.message ?? json.data?.message };
  };
  const confirmed = (visit: string, changes = {}) => ({ event: 'confirmed', id: `order-${randomUUID()}`, visit, source: 'website', happenedAt: new Date().toISOString(), ...changes });
  const visitCode = (page: string | null) => new URL(page!).searchParams.get('cf_visit')!;
  const testTracking = async (advertiser: string, campaignId: string, key: Key, source = 'website') => {
    const { page } = (await call(advertiser, 'POST', `campaigns/${campaignId}/offer/tracking-test`, { source })).data;
    return report(key, confirmed(visitCode(page), { source }));
  };
  const startOffer = async (advertiser: string, c: { id: string; creativeId: string }, changes = {}, money = 100000) => {
    const path = `campaigns/${c.id}/offer`;
    expect((await call(advertiser, 'PUT', path, offer(c.creativeId, changes))).status).toBe(200);
    if (money) await call(advertiser, 'POST', `${path}/test-money`, { usdCents: money });
    const key: Key = (await call(advertiser, 'POST', `${path}/key`)).data;
    expect((await testTracking(advertiser, c.id, key)).result).toBe('test_passed');
    expect((await call(advertiser, 'POST', `${path}/start`)).data.offer).toMatchObject({ active: true, available: true, tracking: { status: 'working' } });
    return key;
  };
  /** An advertiser with a running offer, and a partner who has a link to it. */
  const shared = async (changes = {}, money = 100000) => {
    const advertiser = await user(), partner = await user(), c = await campaign(advertiser);
    const key = await startOffer(advertiser, c, changes, money);
    await pass(partner);
    const item = (await call(partner, 'GET', 'offers')).data.find((o: any) => o.page === c.page);
    const made = await call(partner, 'POST', `offers/${item.id}/link`);
    const short = made.data.link.path as string;
    expect(short).toMatch(/^\/a\/[A-Za-z0-9]{8}$/);
    // The website sends /a/code here.
    return { advertiser, partner, c, key, visit: async () => visitCode((await open(short.replace('/a/', '/api/v1/partner-links/open/'))).to),
      offerId: item.id as string, short, path: short.replace('/a/', '/api/v1/partner-links/open/') };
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
    admin = await user();
    await pool.query("INSERT INTO platform_roles(key, label, scopes) VALUES ('ads_admin', 'Ads Administrator', ARRAY['ads']), ('ads_support', 'Ads Support', ARRAY['ads']) ON CONFLICT DO NOTHING");
    await role(admin, 'ads_admin');
  });
  afterAll(async () => {
    await app?.close(); await pool?.end();
    if (previous === undefined) delete process.env.JWT_ACCESS_SECRET; else process.env.JWT_ACCESS_SECRET = previous;
  });

  it('needs a sign-in for everything except opening a link and signed results', async () => {
    const id = randomUUID();
    for (const [method, path] of [['GET', 'campaigns'], ['PUT', `campaigns/${id}/offer`], ['GET', 'me'], ['POST', 'me'], ['GET', 'offers'], ['POST', `offers/${id}/link`],
      ['GET', 'id-checks'], ['GET', 'earnings'], ['GET', 'tracking-checks'], ['POST', 'earnings/release-due'],
      ['POST', `tracking-checks/${id}/stop`], ['POST', `tracking-checks/${id}/clear`],
      ...['start', 'stop', 'test-money', 'key', 'tracking-test'].map(step => ['POST', `campaigns/${id}/offer/${step}`]), ['POST', `id-checks/${id}/details`], ['POST', `id-checks/${id}/decision`]])
      expect((await call(null, method, path)).status).toBe(401);
  });

  it('only the owner of an approved, running campaign can offer commission, and only on its approved pages', async () => {
    const owner = await user(), stranger = await user(), c = await campaign(owner), other = await campaign(owner);
    const path = `campaigns/${c.id}/offer`;
    expect((await call(stranger, 'PUT', path, offer(c.creativeId))).status).toBe(404);
    for (const creativeId of [other.creativeId, await c.ad('https://shop.example.test/waiting', 'pending'), await c.ad('javascript:alert(1)'), randomUUID()])
      expect((await call(owner, 'PUT', path, offer(creativeId))).status).toBe(400);
    for (const bad of [{ commissionUsdCents: 0 }, { commissionUsdCents: 1.5 }, { commissionUsdCents: -5 }, { conversion: 'click' }, { conversion: '  a  ' }, { conversion: 'x'.repeat(61) }, { page: 'https://evil.example.test' }, { dailyLimitUsdCents: 499 }, { returnDays: 181 }, { sources: [] }, { sources: ['browser'] }, { active: true }])
      expect((await call(owner, 'PUT', path, offer(c.creativeId, bad))).status).toBe(400);
    for (const change of ["status='paused'", "moderation_status='rejected'", 'content_revision=2', 'submission_intent_id=gen_random_uuid()']) {
      const d = await campaign(owner);
      await pool.query(`UPDATE ads_campaigns SET ${change} WHERE id=$1`, [d.id]);
      expect((await call(owner, 'PUT', `campaigns/${d.id}/offer`, offer(d.creativeId))).status).toBe(409);
    }
    expect(await rows('SELECT o.id FROM partner_links.offers o JOIN ads_campaigns c ON c.id=o.campaign_id WHERE c.advertiser_id=$1', [owner])).toEqual([]);

    const saved = await call(owner, 'PUT', path, offer(c.creativeId));
    expect(saved.data).toMatchObject({ id: c.id, running: true, offer: { commissionUsdCents: 500, active: false, available: false, partners: 0, tracking: { status: 'not_set_up' } } });
    expect(saved.data.pages).toEqual([{ creativeId: c.creativeId, url: c.page }]);
    await call(owner, 'PUT', path, offer(c.creativeId, { commissionUsdCents: 700, conversion: '  first   paid subscription ' }));
    expect(await rows('SELECT commission_usd_cents, conversion FROM partner_links.offers WHERE campaign_id=$1', [c.id])).toEqual([{ commission_usd_cents: 700, conversion: 'first paid subscription' }]);
    expect((await call(stranger, 'GET', 'campaigns')).data).toEqual([]);
    for (const step of ['start', 'stop', 'key']) expect((await call(stranger, 'POST', `${path}/${step}`)).status).toBe(404);
  });

  it('takes made-up ID details only, keeps them encrypted and waits for staff', async () => {
    const person = await user(), today = new Date(), young = `${today.getUTCFullYear() - 17}-01-01`;
    expect((await call(person, 'GET', 'me')).data).toEqual({ idCheck: 'not_started', reason: null });
    for (const [bad, status] of [[{ idNumber: '12345678901' }, 400], [{ idType: 'library card' }, 400], [{ fullName: ' ' }, 400], [{ country: 'GH' }, 400],
      [{ dateOfBirth: '1995-02-30' }, 400], [{ promisesLabels: false }, 400], [{ dateOfBirth: young }, 403]] as const)
      expect((await call(person, 'POST', 'me', details(bad))).status).toBe(status);
    expect(await rows('SELECT 1 FROM partner_links.partners WHERE user_id=$1', [person])).toEqual([]);

    const sent = details({ fullName: 'Zebedee Madeup' });
    expect((await call(person, 'POST', 'me', sent)).data).toEqual({ idCheck: 'waiting', reason: null });
    expect((await call(person, 'POST', 'me', details())).status).toBe(409);
    expect((await call(person, 'GET', 'offers')).status).toBe(403);
    expect((await call(person, 'POST', `offers/${randomUUID()}/link`)).status).toBe(403);
    const saved = JSON.stringify([await rows('SELECT * FROM partner_links.partners WHERE user_id=$1', [person]), await rows('SELECT * FROM partner_links.id_check_events WHERE partner_id=$1', [person])]);
    for (const secretText of ['Zebedee', '1995-05-05', sent.idNumber]) expect(saved).not.toContain(secretText);

    const listed = (await call(admin, 'GET', 'id-checks')).data.find((item: any) => item.email === `${person}@example.test`);
    expect(Object.keys(listed).sort()).toEqual(['email', 'submissionId', 'submittedAt']);
    expect((await call(admin, 'POST', `id-checks/${listed.submissionId}/details`)).data)
      .toEqual({ fullName: 'Zebedee Madeup', dateOfBirth: '1995-05-05', idType: 'nin', idNumber: sent.idNumber, usedByAnotherAccount: false });
  });

  it('only admins see ID details or decide, never on their own, and each step is recorded', async () => {
    const person = await user(), support = await user();
    await role(support, 'ads_support');
    await call(person, 'POST', 'me', details());
    const id = await waitingFor(person);
    for (const someone of [person, support]) {
      expect((await call(someone, 'GET', 'id-checks')).status).toBe(403);
      expect((await call(someone, 'POST', `id-checks/${id}/details`)).status).toBe(403);
      expect((await call(someone, 'POST', `id-checks/${id}/decision`, { passed: true })).status).toBe(403);
    }
    expect((await call(admin, 'POST', `id-checks/${id}/decision`, { passed: true })).message).toBe('Open the details before you decide.');
    expect((await decide(person, { passed: false })).status).toBe(400);
    expect((await decide(person, { passed: false, reason: 'The name does not match the ID.' })).status).toBe(201);
    expect((await call(person, 'GET', 'me')).data).toEqual({ idCheck: 'failed', reason: 'The name does not match the ID.' });
    expect((await rows('SELECT DISTINCT action FROM partner_links.id_check_events WHERE partner_id=$1 ORDER BY 1', [person])).map(row => row.action)).toEqual(['failed', 'sent', 'viewed']);

    // New details need a new look: the old page cannot decide on them.
    expect((await call(person, 'POST', 'me', details())).data.idCheck).toBe('waiting');
    expect((await call(admin, 'POST', `id-checks/${id}/decision`, { passed: true })).status).toBe(409);
    expect((await decide(person)).data).toEqual({ idCheck: 'passed' });
    expect((await call(person, 'POST', 'me', details())).status).toBe(409);

    const self = await user();
    await role(self, 'ads_admin');
    await call(self, 'POST', 'me', details());
    expect((await decide(self, { passed: true }, self)).status).toBe(403);
  });

  it('one ID passes for one account only, even when two are decided at once', async () => {
    const first = await user(), second = await user(), idNumber = `TEST-${randomUUID().slice(0, 8)}`;
    await call(first, 'POST', 'me', details({ idNumber }));
    await call(second, 'POST', 'me', details({ idNumber: idNumber.toLowerCase() }));
    expect((await call(admin, 'POST', `id-checks/${await waitingFor(second)}/details`)).data.usedByAnotherAccount).toBe(true);
    expect((await Promise.all([decide(first), decide(second)])).map(result => result.status).sort()).toEqual([201, 409]);
  });

  it('makes a longer code when a short one is taken', async () => {
    const { offerId, short } = await shared(), next = await user();
    await pass(next);
    const crypto = require('node:crypto'), alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz';
    const taken = [...short.slice(3)].map(letter => alphabet.indexOf(letter));
    const real = crypto.randomInt;
    const spy = jest.spyOn(crypto, 'randomInt').mockImplementation((...args: unknown[]) => taken.length ? taken.shift() : real(...args));
    try { expect((await call(next, 'POST', `offers/${offerId}/link`)).data.link.path).toMatch(/^\/a\/[A-Za-z0-9]{9}$/); } finally { spy.mockRestore(); }
  });

  it('gives one link per partner, even when asked many times at once, and never for your own campaign', async () => {
    const { advertiser, partner, offerId, short } = await shared();
    const again = await Promise.all(Array.from({ length: 6 }, () => call(partner, 'POST', `offers/${offerId}/link`)));
    expect(new Set(again.map(result => result.data.link.path))).toEqual(new Set([short]));
    expect(await rows('SELECT 1 FROM partner_links.links WHERE offer_id=$1', [offerId])).toHaveLength(1);
    await pass(advertiser);
    expect((await call(advertiser, 'GET', 'offers')).data.some((o: any) => o.id === offerId)).toBe(false);
    expect((await call(advertiser, 'POST', `offers/${offerId}/link`)).status).toBe(403);
    expect(Object.keys((await call(partner, 'GET', 'offers')).data[0]).sort())
      .toEqual(['available', 'commissionUsdCents', 'conversion', 'earnsUsdCents', 'id', 'link', 'page', 'title', 'tracking']);
  });

  it('opens the approved page and nothing else, and counts people apart from previews', async () => {
    const { c, partner, offerId, path } = await shared();
    const other = 'https://evil.example.test/';
    for (const extra of ['', `?url=${other}`, `?to=${encodeURIComponent(other)}&redirect=${other}&next=//evil.example.test`])
    {
      const opened = await open(path + extra);
      expect(opened).toMatchObject({ status: 302, cache: 'no-store' });
      expect(opened.to).toBe(`${c.page}?cf_visit=${visitCode(opened.to)}`);
      expect(visitCode(opened.to)).toMatch(/^[\w-]{22}$/);
    }
    // A preview gets no visit code, so it can never lead to a result.
    expect((await open(path, { headers: { 'User-Agent': 'Googlebot/2.1' } })).to).toBe(c.page);
    await open(path, { method: 'HEAD' });
    expect((await call(partner, 'GET', 'offers')).data.find((o: any) => o.id === offerId).link.openings).toBe(3);
    expect(await rows('SELECT automated, count(*)::int n FROM partner_links.visits v JOIN partner_links.links l ON l.id=v.link_id WHERE l.offer_id=$1 GROUP BY 1 ORDER BY 1', [offerId]))
      .toEqual([{ automated: false, n: 3 }, { automated: true, n: 2 }]);
    for (const wrong of ['A'.repeat(8), 'A'.repeat(17), 'short', encodeURIComponent(other), '%27%20OR%201=1--'])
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
    expect((await call(advertiser, 'POST', `campaigns/${c.id}/offer/stop`)).data.offer.active).toBe(false);
    expect((await call(partner, 'GET', 'offers')).data.find((o: any) => o.id === offerId).available).toBe(false);
    expect((await call(partner, 'POST', `offers/${offerId}/link`)).status).toBe(409);
  });

  it('an offer starts only after money and a passed test for each source, and a new page or key needs a new test', async () => {
    const advertiser = await user(), c = await campaign(advertiser), path = `campaigns/${c.id}/offer`;
    await call(advertiser, 'PUT', path, offer(c.creativeId, { sources: ['app', 'website'] }));
    const start = async () => (await call(advertiser, 'POST', `${path}/start`)).message;
    expect(await start()).toMatch(/Test your tracking/);
    expect((await call(advertiser, 'POST', `${path}/tracking-test`, { source: 'website' })).message).toBe('Make a key first.');
    const key: Key = (await call(advertiser, 'POST', `${path}/key`)).data;
    expect(JSON.stringify(await rows('SELECT * FROM partner_links.offers WHERE id=$1', [key.offerId]))).not.toContain(key.key);
    expect((await testTracking(advertiser, c.id, key)).result).toBe('test_passed');
    expect(await start()).toMatch(/Test your tracking/);
    const { page } = (await call(advertiser, 'POST', `${path}/tracking-test`, { source: 'app' })).data;
    expect((await report(key, confirmed(visitCode(page)))).message).toBe('This was a test for the app, but the result says website.');
    expect((await testTracking(advertiser, c.id, key, 'app')).result).toBe('test_passed');
    expect(await start()).toMatch(/Add enough money/);
    await call(advertiser, 'POST', `${path}/test-money`, { usdCents: 1000 });
    expect(await start()).toBeUndefined();
    expect(await rows('SELECT 1 FROM partner_links.results WHERE offer_id=$1', [key.offerId])).toEqual([]);

    const moved = await c.ad('https://shop.example.test/new-page');
    expect((await call(advertiser, 'PUT', path, offer(moved, { sources: ['website'] }))).data.offer).toMatchObject({ active: false, tracking: { status: 'not_set_up' } });
    await testTracking(advertiser, c.id, key);
    expect(await start()).toBeUndefined();
    const next: Key = (await call(advertiser, 'POST', `${path}/key`)).data;
    expect((await call(advertiser, 'GET', 'campaigns')).data[0].offer.active).toBe(false);
    expect((await testTracking(advertiser, c.id, key)).status).toBe(401);
    expect((await testTracking(advertiser, c.id, next)).result).toBe('test_passed');
  });

  it('counts one signed result once, at the terms of the visit, and holds it for 30 days or the return time', async () => {
    const { advertiser, partner, c, key, visit } = await shared({ returnDays: 45 });
    const code = await visit();
    await call(advertiser, 'PUT', `campaigns/${c.id}/offer`, offer(c.creativeId, { commissionUsdCents: 100, conversion: 'cheaper thing', returnDays: 0 }));
    const body = confirmed(code);
    const answers = await Promise.all(Array.from({ length: 6 }, () => report(key, body)));
    expect(answers.map(answer => answer.result).sort()).toEqual([...Array(5).fill('already_received'), 'received']);
    const [saved] = await rows("SELECT *, round(extract(epoch FROM hold_until - happened_at) / 86400)::int AS days FROM partner_links.results WHERE offer_id=$1", [key.offerId]);
    expect(saved).toMatchObject({ commission_usd_cents: 500, partner_usd_cents: 275, conversion: 'paid order', status: 'held', days: 45 });
    expect((await call(partner, 'GET', 'earnings')).data).toMatchObject({ heldUsdCents: 275, releasedUsdCents: 0, results: [{ usdCents: 275, status: 'held' }] });
    await report(key, confirmed(await visit()));
    expect((await rows('SELECT round(extract(epoch FROM hold_until - happened_at) / 86400)::int AS days FROM partner_links.results WHERE offer_id=$1 ORDER BY received_at', [key.offerId])).map(row => row.days)).toEqual([45, 30]);
  });

  it('refuses forged, changed and old messages, and such messages never stop an offer', async () => {
    const { advertiser, key, visit } = await shared(), other = await shared();
    const code = await visit(), body = confirmed(code);
    const bad = [
      await report({ ...key, key: '0'.repeat(64) }, body), await report({ ...key, key: other.key.key }, body), await report({ offerId: randomUUID(), key: key.key }, body),
      await report(key, body, { sign: { id: 'changed' } }), await report(key, body, { at: Date.now() - 6 * 60000 }), await report(key, body, { at: Date.now() + 6 * 60000 }),
    ];
    expect(bad.map(answer => answer.status)).toEqual(Array(6).fill(401));
    expect(await rows('SELECT 1 FROM partner_links.results WHERE offer_id=$1', [key.offerId])).toEqual([]);
    const mine = async () => (await call(advertiser, 'GET', 'campaigns')).data[0].offer;
    expect(await mine()).toMatchObject({ active: true, available: true, tracking: { status: 'check' } });
    expect((await report(key, body)).result).toBe('received');
    expect((await mine()).tracking.status).toBe('working');
    expect(reportText('1', { event: 'a', id: 'b' })).toBe('1\na\nb\n\n\n\n');
  });

  it('flags real mistakes, stops the offer after three, and opens it again after a passed test', async () => {
    const { advertiser, partner, c, key, visit, path, offerId } = await shared(), other = await shared();
    const code = await visit(), hour = 3600000;
    expect((await report(key, confirmed(await other.visit()))).message).toMatch(/keeps cf_visit/);
    expect((await call(advertiser, 'GET', 'campaigns')).data[0].offer.tracking.status).toBe('check');
    await report(key, confirmed(code));
    for (const wrong of [{ happenedAt: 'yesterday' }, { happenedAt: new Date(Date.now() - hour).toISOString() }]) expect((await report(key, confirmed(code, wrong))).status).toBe(422);
    expect((await open(path)).status).toBe(302);
    expect((await report(key, confirmed(code, { source: 'app' }))).status).toBe(422);
    expect((await open(path)).status).toBe(404);
    expect((await call(advertiser, 'GET', 'campaigns')).data[0].offer).toMatchObject({ active: false, tracking: { status: 'problem' } });
    expect((await call(partner, 'GET', 'offers')).data.find((o: any) => o.id === offerId)).toMatchObject({ available: false, tracking: 'problem' });
    expect((await call(admin, 'GET', 'tracking-checks')).data[0].tracking.status).toBe('problem');
    expect((await call(advertiser, 'POST', `campaigns/${c.id}/offer/start`)).status).toBe(409);
    // Missed results can still be sent while it is stopped.
    expect((await report(key, confirmed(code))).result).toBe('received');
    expect((await testTracking(advertiser, c.id, key)).result).toBe('test_passed');
    expect((await call(advertiser, 'POST', `campaigns/${c.id}/offer/start`)).data.offer.available).toBe(true);
    expect((await open(path)).status).toBe(302);
  });

  it('warns about many visits without a result', async () => {
    const { advertiser, key, visit } = await shared();
    const status = async () => (await call(advertiser, 'GET', 'campaigns')).data[0].offer.tracking.status;
    for (let i = 0; i < 19; i++) await visit();
    expect(await status()).toBe('working');
    const last = await visit();
    expect(await status()).toBe('check');
    await report(key, confirmed(last));
    expect(await status()).toBe('working');
  });

  it('counts a result for 7 days after the visit, even when it is sent late', async () => {
    const { key, visit } = await shared(), day = 86400000;
    const on = async (happenedDaysAfter: number) => {
      const code = await visit();
      await pool.query("UPDATE partner_links.visits SET opened_at = now() - interval '20 days' WHERE code=$1", [code]);
      return (await report(key, confirmed(code, { happenedAt: new Date(Date.now() - 20 * day + happenedDaysAfter * day).toISOString() }))).result;
    };
    expect(await on(6.9)).toBe('received');
    expect(await on(7.1)).toBe('not_counted');
  });

  it('never spends more than the money added, keeps extra results waiting, and stops new visits', async () => {
    const { advertiser, partner, c, key, visit, path } = await shared({}, 1200);
    const codes = [await visit(), await visit(), await visit(), await visit()];
    await Promise.all(codes.map(code => report(key, confirmed(code))));
    const statuses = async () => (await rows('SELECT status FROM partner_links.results WHERE offer_id=$1 ORDER BY status', [key.offerId])).map(row => row.status);
    expect(await statuses()).toEqual(['held', 'held', 'waiting_for_money', 'waiting_for_money']);
    expect((await call(advertiser, 'GET', 'campaigns')).data[0].offer).toMatchObject({ moneyLeftUsdCents: 200, waitingForMoney: 2, available: false });
    expect((await call(partner, 'GET', 'earnings')).data).toMatchObject({ heldUsdCents: 550, waitingUsdCents: 550 });
    expect((await open(path)).status).toBe(404);
    expect((await call(advertiser, 'POST', `campaigns/${c.id}/offer/test-money`, { usdCents: -500 })).status).toBe(400);
    await call(advertiser, 'POST', `campaigns/${c.id}/offer/test-money`, { usdCents: 1300 });
    expect(await statuses()).toEqual(['held', 'held', 'held', 'held']);
    expect((await open(path)).status).toBe(302);
  });

  it('stops new visits at the daily limit but still counts earlier visits', async () => {
    const { key, visit, path } = await shared({ dailyLimitUsdCents: 600 });
    const codes = [await visit(), await visit()];
    expect((await report(key, confirmed(codes[0]))).result).toBe('received');
    expect((await open(path)).status).toBe(404);
    expect((await report(key, confirmed(codes[1]))).result).toBe('received');
    await pool.query("UPDATE partner_links.results SET received_at = received_at - interval '1 day' WHERE offer_id=$1", [key.offerId]);
    expect((await open(path)).status).toBe(302);
  });

  it('a cancelled result returns the money once and shows the partner why, before and after release', async () => {
    const { advertiser, partner, key, visit } = await shared();
    const first = confirmed(await visit()), second = confirmed(await visit());
    await report(key, first); await report(key, second);
    const cancel = (id: string, reason = 'The buyer returned the shoes.') => report(key, { event: 'cancelled', id, reason });
    const left = async () => (await call(advertiser, 'GET', 'campaigns')).data[0].offer.moneyLeftUsdCents;
    expect((await cancel(first.id, '')).status).toBe(422);
    expect((await Promise.all([cancel(first.id), cancel(first.id), cancel(first.id)])).map(answer => answer.result).sort()).toEqual(['already_received', 'already_received', 'cancelled']);
    expect(await left()).toBe(99500);
    expect((await report(key, first)).result).toBe('already_received');

    expect((await call(admin, 'POST', 'earnings/release-due')).status).toBe(201);
    expect((await call(partner, 'GET', 'earnings')).data).toMatchObject({ heldUsdCents: 275, releasedUsdCents: 0 });
    await pool.query("UPDATE partner_links.results SET hold_until = now() - interval '1 minute' WHERE offer_id=$1", [key.offerId]);
    await Promise.all([call(admin, 'POST', 'earnings/release-due'), call(admin, 'POST', 'earnings/release-due')]);
    expect((await call(partner, 'GET', 'earnings')).data).toMatchObject({ heldUsdCents: 0, releasedUsdCents: 275 });
    expect((await cancel(second.id)).result).toBe('cancelled');
    const after = (await call(partner, 'GET', 'earnings')).data;
    expect(after).toMatchObject({ heldUsdCents: 0, releasedUsdCents: 0 });
    expect(after.results.map((item: any) => [item.status, item.reason]).sort()).toEqual([['cancelled', 'The buyer returned the shoes.'], ['refunded', 'The buyer returned the shoes.']]);
    expect(await left()).toBe(100000);
    expect((await rows('SELECT e.status FROM partner_links.result_events e JOIN partner_links.results r ON r.id=e.result_id WHERE r.external_id=$1 ORDER BY e.id', [second.id])).map(row => row.status))
      .toEqual(['held', 'released', 'refunded']);
  });

  it('does not release earnings of a suspended partner', async () => {
    const { partner, key, visit } = await shared();
    await report(key, confirmed(await visit()));
    await pool.query("UPDATE partner_links.results SET hold_until = now() - interval '1 minute' WHERE offer_id=$1", [key.offerId]);
    await pool.query("UPDATE users SET status='SUSPENDED' WHERE id=$1", [partner]);
    await call(admin, 'POST', 'earnings/release-due');
    expect(await rows('SELECT status FROM partner_links.results WHERE offer_id=$1', [key.offerId])).toEqual([{ status: 'held' }]);
  });

  it('pays nothing when the partner and advertiser share an ID or a bank account', async () => {
    const bank = (person: string, number: string) => pool.query("INSERT INTO billing_bank_accounts(user_id, bank_name, bank_code, account_number, account_name) VALUES ($1, 'Made-up Bank', '999', $2, 'Made Up')", [person, number]);
    const same = await shared(), different = await shared(), sameId = await shared();
    await bank(same.partner, '0000000001'); await bank(same.advertiser, '0000000001');
    await bank(different.partner, '0000000002'); await bank(different.advertiser, '0000000003');
    await call(sameId.advertiser, 'POST', 'me', details());
    await pool.query('UPDATE partner_links.partners SET id_fingerprint=(SELECT id_fingerprint FROM partner_links.partners WHERE user_id=$2) WHERE user_id=$1', [sameId.advertiser, sameId.partner]);
    for (const [pair, result, status] of [[same, 'not_counted', 'refused'], [different, 'received', 'held'], [sameId, 'not_counted', 'refused']] as const) {
      const answer = await report(pair.key, confirmed(await pair.visit()));
      expect(answer).toEqual({ status: 200, result, message: undefined });
      expect(await rows('SELECT status FROM partner_links.results WHERE offer_id=$1', [pair.key.offerId])).toEqual([{ status }]);
    }
    expect((await call(same.advertiser, 'GET', 'campaigns')).data[0].offer.moneyLeftUsdCents).toBe(100000);
  });

  it('staff can stop an offer for a problem, and only staff can open it again', async () => {
    const { advertiser, c, key, path } = await shared(), start = () => call(advertiser, 'POST', `campaigns/${c.id}/offer/start`);
    expect((await call(advertiser, 'POST', `tracking-checks/${key.offerId}/stop`, { reason: 'Partners say sales are missing.' })).status).toBe(403);
    await call(admin, 'POST', `tracking-checks/${key.offerId}/stop`, { reason: 'Partners say sales are missing.' });
    expect((await open(path)).status).toBe(404);
    expect((await testTracking(advertiser, c.id, key)).result).toBe('test_passed');
    expect((await start()).message).toBe('Partners say sales are missing.');
    expect((await call(admin, 'POST', `tracking-checks/${key.offerId}/clear`)).status).toBe(201);
    expect((await start()).status).toBe(409);
    await testTracking(advertiser, c.id, key);
    expect((await start()).data.offer.available).toBe(true);
  });

  it('changes no campaign budget, wallet or ad record', async () => {
    const { c, key, visit } = await shared();
    await report(key, confirmed(await visit()));
    expect(await rows('SELECT remaining_budget_usd_cents::int n FROM ads_campaigns WHERE id=$1', [c.id])).toEqual([{ n: 5000 }]);
    for (const table of ['ads_interactions', 'ads_placements', 'billing_transactions'])
      expect(await rows(`SELECT count(*)::int n FROM ${table}`)).toEqual([{ n: 0 }]);
  });
});
