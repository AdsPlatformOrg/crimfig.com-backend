import { INestApplication, VersioningType } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { AUCTION_RULES } from '@crimfig/shared';
import { AdsOperationsController } from '../../../api/ads-api/src/modules/ads-operations/ads-operations.controller';
import { AdsOperationsService } from '../../../api/ads-api/src/modules/ads-operations/ads-operations.service';
import { DATABASE_TOKEN } from '../../../api/ads-api/src/modules/database/database.module';
import { paidAdsStatus } from '../../../api/ads-api/src/modules/delivery/paid-ads-status';
import { AdsAccessGuard } from '../../../api/ads-api/src/modules/security/ads-access.guard';
import { AdsStaffGrants } from '../../../api/ads-api/src/modules/security/ads-staff-grants';
import { AdOpportunityController } from '../../../api/billing-api/src/modules/ecosystem/ad-opportunity.controller';
import { AdOpportunityService } from '../../../api/billing-api/src/modules/ecosystem/ad-opportunity.service';
import { DashboardAuthModule } from '../../../shared/src/security/access-token.guard';
import { grantFixture } from './platform-grant-fixture';

const id = 'e68f2fac-09d2-481b-85b2-896300cd169e';
const settings = {
  JWT_ACCESS_SECRET: 'plan0205-route-access-secret',
  INTERNAL_ECOSYSTEM_KEY: 'plan0205-route-internal-key',
  BILLING_API_URL: 'https://billing.plan0205.example.test',
  ADS_EVIDENCE_HASH_SECRET: 'plan0205-route-evidence-secret-32-bytes',
};
const switchOn = { execute: async () => ({ rows: [{ enabled: true, is_locked_off: false }] }) } as any;
const start = async (module: any) => {
  const app: INestApplication = module.createNestApplication({ logger: false });
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
  app.setGlobalPrefix('api');
  await app.listen(0, '127.0.0.1');
  return app;
};
const showsNoSettings = (body: unknown) => {
  for (const value of Object.values(settings)) expect(JSON.stringify(body)).not.toContain(value);
};

describe('PLAN-0205 paid ads status routes over HTTP', () => {
  const saved = { ...process.env };
  const operations = { paidAdsStatus: jest.fn() };
  const status = jest.fn();
  let ads: INestApplication, billing: INestApplication, grants: AdsStaffGrants, adsUrl: string, billingUrl: string;

  beforeAll(async () => {
    Object.assign(process.env, settings);
    delete process.env.ADS_EVIDENCE_HASH_KEY_ID;
    const adsModule = await Test.createTestingModule({
      imports: [DashboardAuthModule],
      controllers: [AdsOperationsController],
      providers: [
        AdsStaffGrants,
        { provide: APP_GUARD, useClass: AdsAccessGuard },
        { provide: ConfigService, useValue: { get: () => undefined } },
        { provide: DATABASE_TOKEN, useValue: { ...grantFixture({}), query: { users: { findFirst: async () => ({ id, email: 'staff@example.test', status: 'ACTIVE' }) } } } },
        { provide: AdsOperationsService, useValue: operations },
      ],
    }).compile();
    grants = adsModule.get(AdsStaffGrants);
    ads = await start(adsModule);
    adsUrl = `${await ads.getUrl()}/api/v1/admin/ads/paid-ads-status`;
    const service = new AdOpportunityService(switchOn);
    status.mockImplementation(() => service.status());
    billing = await start(await Test.createTestingModule({
      controllers: [AdOpportunityController],
      providers: [{ provide: AdOpportunityService, useValue: { status } }],
    }).compile());
    billingUrl = `${await billing.getUrl()}/api/v1/ecosystem/ad-opportunities/status`;
  });
  beforeEach(() => {
    Object.assign(process.env, settings);
    jest.restoreAllMocks();
    status.mockClear();
    operations.paidAdsStatus.mockReset().mockImplementation(() => paidAdsStatus(switchOn, {
      status: async () => ({ ready: true, reasonCodes: [], rulesVersion: AUCTION_RULES.version }),
    } as any));
  });
  afterAll(async () => { await ads?.close(); await billing?.close(); process.env = { ...saved }; });

  const signedIn = () => ({ Authorization: `Bearer ${new JwtService({ secret: settings.JWT_ACCESS_SECRET }).sign({ sub: id, email: 'staff@example.test', type: 'access', roles: ['super_admin'] }, { expiresIn: '5m' })}` });

  it('Ads refuses visitors, people without a staff role and finance staff', async () => {
    expect((await fetch(adsUrl)).status).toBe(401);
    expect((await fetch(adsUrl, { headers: { 'x-internal-key': settings.INTERNAL_ECOSYSTEM_KEY } })).status).toBe(401);
    expect((await fetch(adsUrl, { headers: signedIn() })).status).toBe(403);
    jest.spyOn(grants, 'rolesFor').mockResolvedValue(['ads_finance']);
    expect((await fetch(adsUrl, { headers: signedIn() })).status).toBe(403);
    expect(operations.paidAdsStatus).not.toHaveBeenCalled();
  });

  it.each(['ads_admin', 'super_admin', 'ads_reviewer', 'ads_manager', 'ads_support'])('Ads answers %s without any setting value', async (role) => {
    jest.spyOn(grants, 'rolesFor').mockResolvedValue([role] as any);
    const response = await fetch(adsUrl, { headers: signedIn() });
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body).toEqual({ status: 'success', data: { ready: true, reasons: [], rulesVersion: AUCTION_RULES.version, checkedAt: expect.any(String) } });
    showsNoSettings(body);
  });

  it.each([
    ['no key', {}],
    ['a wrong key of another length', { 'x-internal-key': 'wrong' }],
    ['a wrong key of the same length', { 'x-internal-key': 'x'.repeat(settings.INTERNAL_ECOSYSTEM_KEY.length) }],
  ])('Billing refuses %s', async (_name, headers) => {
    const response = await fetch(billingUrl, { headers: headers as Record<string, string> });
    expect(response.status).toBe(401);
    showsNoSettings(await response.json());
    expect(status).not.toHaveBeenCalled();
  });

  it('Billing refuses staff sign-ins, and everyone when its own key is missing', async () => {
    expect((await fetch(billingUrl, { headers: signedIn() })).status).toBe(401);
    delete process.env.INTERNAL_ECOSYSTEM_KEY;
    expect((await fetch(billingUrl, { headers: { 'x-internal-key': settings.INTERNAL_ECOSYSTEM_KEY } })).status).toBe(401);
    expect(status).not.toHaveBeenCalled();
  });

  it('Billing answers the internal key on the status route, without any setting value', async () => {
    const response = await fetch(billingUrl, { headers: { 'x-internal-key': settings.INTERNAL_ECOSYSTEM_KEY } });
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body).toEqual({ status: 'success', data: { ready: true, reasonCodes: [], rulesVersion: AUCTION_RULES.version, adTypes: ['image'] } });
    showsNoSettings(body);
  });
});
