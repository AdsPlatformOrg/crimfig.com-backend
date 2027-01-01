jest.mock('../../src/config/config', () => ({ config: { JWT: {}, ENCRYPTION: {}, FINANCIAL_AUTH: {} } }));
import { ADS_ROLES_KEY } from '../../../api/ads-api/src/modules/security/ads-staff-grants';
import { AdminAdstationDirectCampaignController } from '../../../api/ads-api/src/modules/adstation/adstation.controller';
import { AdminCfigController } from '../../../api/ads-api/src/modules/cfig/cfig.controller';
import { AdminEnvKeysController } from '../../../api/ads-api/src/modules/ecosystem/admin-env-keys.controller';
import { AdminHouseAdsController } from '../../../api/ads-api/src/modules/delivery/admin-house-ads.controller';
import { AdminPerformanceController } from '../../../api/ads-api/src/modules/delivery/admin-performance.controller';
import { AdminPlatformMetricsController } from '../../../api/ads-api/src/modules/ecosystem/admin-platform-metrics.controller';
import { AdminReportsController } from '../../../api/ads-api/src/modules/report-access/reports.controller';
import { AdminRewardsControlsController } from '../../../api/ads-api/src/modules/advertiser-milestones/admin-rewards-controls.controller';
import { AdsOperationsController } from '../../../api/ads-api/src/modules/ads-operations/ads-operations.controller';
import { CampaignsController } from '../../../api/ads-api/src/modules/campaigns/campaigns.controller';
import { ClickAuditController } from '../../../api/ads-api/src/modules/analytics/click-audit.controller';
import { ModerationController } from '../../../api/ads-api/src/modules/moderation/moderation.controller';
import { SchedulingMonitorController } from '../../../api/ads-api/src/modules/scheduling/scheduling-monitor.controller';
import { TrafficQualityController } from '../../../api/ads-api/src/modules/delivery/traffic-quality.controller';
import { AdminSecurityController } from '../../../api/billing-api/src/modules/withdrawals/admin-security.controller';
import { EmailTemplatesController } from '../../src/modules/email/email-templates.controller';
import { ErrorMonitorAdminController } from '../../src/modules/error-monitor/error-monitor.controller';
import { ADMIN_PAGES, type AdminPage, pageGrants, pageNeeds } from '../../src/modules/platform-access/admin-pages';
import { SUPPORT_ROLES } from '../../src/modules/support/support-policy';
import { securityNoticeText } from '../../src/modules/email/security-notice-text';
import { AUTH_ROLES_KEY } from '../../src/security/auth-staff-grants';

/** The route each page loads first. */
const routes: Partial<Record<AdminPage, [any, string]>> = {
  admin_overview: [AdminPlatformMetricsController, 'overview'], moderation: [ModerationController, 'listSubmissions'],
  admin_website_approvals: [AdsOperationsController, 'adminListWebsites'], admin_websites: [AdminPerformanceController, 'websites'], admin_slots: [AdminPerformanceController, 'slots'],
  admin_adstation: [AdminAdstationDirectCampaignController, 'list'], house_ads: [AdminHouseAdsController, 'listHouseCreatives'], house_performance: [AdminPerformanceController, 'house'],
  click_audit: [ClickAuditController, 'list'], admin_traffic_quality: [TrafficQualityController, 'listPublishers'], admin_auction_logs: [AdsOperationsController, 'listAuctionDecisions'],
  admin_campaign_readiness: [CampaignsController, 'staffCampaignPage'], admin_reports: [AdminReportsController, 'overview'], report_delivery: [AdminReportsController, 'delivery'],
  report_finance: [AdminReportsController, 'finance'], report_contacts: [AdminReportsController, 'contacts'], report_contact_reveal: [AdminReportsController, 'reveal'], report_access: [AdminReportsController, 'access'],
  ad_feedback: [AdminPerformanceController, 'feedback'], admin_rewards_controls: [AdminRewardsControlsController, 'overview'], admin_cfig: [AdminCfigController, 'summary'],
  cfig_policies: [AdminCfigController, 'policies'], cfig_reserve: [AdminCfigController, 'reserve'], admin_env_keys: [AdminEnvKeysController, 'list'], admin_tests: [SchedulingMonitorController, 'getSchedulingHealth'],
};
const roles = (key: string, type: any, method: string): string[] => {
  expect(typeof type.prototype[method]).toBe('function');
  return Reflect.getMetadata(key, type.prototype[method]) ?? Reflect.getMetadata(key, type);
};
const scoped = (list: readonly string[], scope: string) => list.map(role => `${role}:${scope}`).sort();

describe('PLAN0224 the list of admin pages', () => {
  it('gives every Ads page to the same roles as its route', () => {
    const pages = (Object.keys(ADMIN_PAGES) as AdminPage[]).filter(id => ADMIN_PAGES[id].app === 'ads');
    expect(Object.keys(routes).sort()).toEqual([...pages].sort());
    for (const id of pages) expect([id, pageGrants(id).sort()]).toEqual([id, scoped(roles(ADS_ROLES_KEY, ...routes[id]!), 'ads')]);
  });
  it('gives every Account page to the same roles as its route', () => {
    expect(pageGrants('email_templates').sort()).toEqual(scoped(Reflect.getMetadata(AUTH_ROLES_KEY, EmailTemplatesController), 'auth'));
    expect(pageGrants('error_monitor').sort()).toEqual(scoped(Reflect.getMetadata(AUTH_ROLES_KEY, ErrorMonitorAdminController), 'auth'));
    for (const id of ['admin_support', 'deletions'] as const) expect(pageGrants(id).sort()).toEqual(scoped(SUPPORT_ROLES, 'auth'));
    expect(pageGrants('platform_access')).toEqual(['super_admin:auth']);
  });
  it('gives the Billing pages only to Platform Admin in Billing', async () => {
    for (const id of ['billing_admin', 'security'] as const) expect(pageGrants(id)).toEqual(['super_admin:billing']);
    expect(pageGrants('approve_withdrawals')).toEqual(['super_admin:auth_finance']);
    for (const [role, allowed] of [['super_admin', true], ['billing_admin', false], ['billing_support', false]] as const) {
      const security = { status: jest.fn().mockResolvedValue({}) }, controller = new AdminSecurityController({ rolesFor: async () => [role] } as any, security as any);
      const answer = controller.status({ user: { sub: 'someone' } } as any);
      await (allowed ? expect(answer).resolves.toBeDefined() : expect(answer).rejects.toThrow('Platform administrator access required'));
    }
  });
  it('says what is missing in plain words', () => {
    expect(pageNeeds('platform_access')).toBe('Manage admin access');
    expect(pageNeeds('error_monitor')).toBe('Platform Admin');
    expect(pageNeeds('admin_traffic_quality')).toBe('Platform Admin, Ads Administrator or Ads Finance');
  });
});

describe('PLAN0224 access emails', () => {
  it('names the role in an email about an independent role', () => {
    const given = securityNoticeText('admin_access_given', { role: 'Ads Support', audience: 'account' });
    expect(given.subject).toBe('Staff access was given'); expect(given.body).toBe('Staff access was given to your CrimFig account. Access: Ads Support.');
    const removed = securityNoticeText('admin_access_removed', { role: 'Ads Support', audience: 'security' });
    expect(removed.body).toBe('Staff access was removed from a CrimFig account. Access: Ads Support.');
  });
});
