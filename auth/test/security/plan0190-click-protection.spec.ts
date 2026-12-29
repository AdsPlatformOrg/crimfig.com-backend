import { Controller, Get, Module } from '@nestjs/common';
import { APP_INTERCEPTOR, NestFactory } from '@nestjs/core';
import { assessPublisherTrafficQuality, type PublisherCohortMetrics } from '../../../api/ads-api/src/modules/delivery/traffic-quality-policy';
import { TrafficQualityController } from '../../../api/ads-api/src/modules/delivery/traffic-quality.controller';
import { PromotersService } from '../../../api/ads-api/src/modules/promoters/promoters.service';
import { ADS_ROLES_KEY, AdsRoles } from '../../../api/ads-api/src/modules/security/ads-staff-grants';
import { PrivateRiskInterceptor, withoutPrivateRisk } from '../../../api/ads-api/src/modules/security/private-risk.interceptor';

const cohort = (extra: Partial<PublisherCohortMetrics> = {}): PublisherCohortMetrics => ({
  promoterId: 'p', websiteId: 'w', visitorCount: 30, distinctIpCount: 30, clickCount: 1, clickingVisitorCount: 1, baselineCtr: 0.02,
  medianRenderToClickMs: 9000, synchronizedBurstRatio: 0, dominantSourceShare: 0.3, dominantSourceClass: 'direct_or_unknown', asnConcentrationRatio: 0,
  continuityRepeatClickCount: 0, distinctCampaignsClicked: 1, dominantCampaignShare: 0.5, advertiserDisputeCount: 0, ...extra });
const held = (extra: Partial<PublisherCohortMetrics>) => assessPublisherTrafficQuality(cohort(extra), 'enforced').disposition === 'quarantined';

@Controller()
class Probe {
  private row = () => ({ data: [{ domain: 'a.test', trustScore: 50, createdAt: new Date(0), nested: { trafficRiskStatus: 'shadow', count: 1n.toString() } }] });
  @Get('promoter') promoter() { return this.row(); }
  @AdsRoles('ads_admin') @Get('staff') staff() { return this.row(); }
}
@Module({ controllers: [Probe], providers: [{ provide: APP_INTERCEPTOR, useClass: PrivateRiskInterceptor }] })
class ProbeModule {}

describe('PLAN-0190 group report', () => {
  test('a group sent to one advertiser is held', () => {
    expect(held({ clickCount: 27, clickingVisitorCount: 27, dominantCampaignShare: 0.95 })).toBe(true);
  });
  test('one person clicking repeatedly never holds the one genuine click', () => {
    expect(held({ visitorCount: 1, distinctIpCount: 1, clickCount: 5, continuityRepeatClickCount: 4, medianRenderToClickMs: 400 })).toBe(false);
  });
  test('a busy page and a good day are not held', () => {
    expect(held({ visitorCount: 500, distinctIpCount: 480, clickCount: 10, clickingVisitorCount: 10, dominantSourceShare: 0.95, dominantSourceClass: 'social' })).toBe(false);
    expect(held({ visitorCount: 100, clickCount: 8, clickingVisitorCount: 8 })).toBe(false);
  });
});

describe('PLAN-0190 quiet handling', () => {
  test('only staff routes return trust scores and risk states', async () => {
    const app = await NestFactory.create(ProbeModule, { logger: false });
    try {
      await app.listen(0, '127.0.0.1');
      const read = async (path: string) => (await fetch(`${await app.getUrl()}/${path}`)).json() as any;
      expect(await read('promoter')).toEqual({ data: [{ domain: 'a.test', createdAt: '1970-01-01T00:00:00.000Z', nested: { count: '1' } }] });
      expect((await read('staff')).data[0]).toMatchObject({ trustScore: 50, nested: { trafficRiskStatus: 'shadow' } });
    } finally { await app.close(); }
  }, 30000);
  test('values that are not plain rows pass through unchanged', () => {
    const buffer = Buffer.from('x'), date = new Date();
    expect(withoutPrivateRisk({ buffer, date, none: null })).toEqual({ buffer, date, none: null });
    expect(withoutPrivateRisk(undefined)).toBeUndefined();
  });
  test('the promoter account response has no click checks, score or reasons', async () => {
    const results = [[{ id: 'p1', isSuspended: false, suspensionReason: null }]];
    const chain: any = { from: () => chain, where: () => chain, limit: () => chain, then: (done: any) => Promise.resolve(results.shift()).then(done) };
    const service = Object.assign(Object.create(PromotersService.prototype), { db: { select: () => chain } });
    expect(await service.getQualityMetrics('p1')).toEqual({ promoterId: 'p1', isSuspended: false, suspensionReason: null, status: 'active' });
  });
  test('review actions refuse a request without a signed-in person', async () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const controller = new TrafficQualityController({ execute: jest.fn(), transaction: jest.fn() } as any);
    await expect(controller.resolveQuarantine(id, { decision: 'approved' }, { user: { id } })).rejects.toThrow();
  });
  test('promoters have no route to see or contest click reviews', () => {
    const routes = Object.getOwnPropertyNames(TrafficQualityController.prototype)
      .filter((name) => name !== 'constructor').map((name) => (TrafficQualityController.prototype as any)[name])
      .filter((handler) => Reflect.getMetadata('path', handler) !== undefined);
    expect(routes.length).toBeGreaterThan(5);
    for (const handler of routes) {
      expect(Reflect.getMetadata('path', handler)).toMatch(/^admin\/ads\//);
      expect(Reflect.getMetadata(ADS_ROLES_KEY, handler)?.length).toBeGreaterThan(0);
    }
  });
});
