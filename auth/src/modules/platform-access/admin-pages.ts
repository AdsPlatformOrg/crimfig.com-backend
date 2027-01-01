import { ACCESS_CHOICES, type PlatformScope } from "@crimfig/database/schema";

type Grant = `${string}:${PlatformScope}`;
/** A pick on the access page, or one Ads or Accounts role. */
const NEEDS = {
  platform_admin: { label: ACCESS_CHOICES.platform_admin.label, ads: "super_admin:ads", billing: "super_admin:billing", auth: "platform_admin:auth" },
  manage_access: { label: ACCESS_CHOICES.manage_access.label, grant: "super_admin:auth" },
  approve_withdrawals: { label: ACCESS_CHOICES.approve_withdrawals.label, grant: "super_admin:auth_finance" },
  ads_admin: { label: "Ads Administrator", grant: "ads_admin:ads" },
  ads_reviewer: { label: "Ads Reviewer", grant: "ads_reviewer:ads" },
  ads_manager: { label: "Ads Manager", grant: "ads_manager:ads" },
  ads_finance: { label: "Ads Finance", grant: "ads_finance:ads" },
  ads_support: { label: "Ads Support", grant: "ads_support:ads" },
  report_auditor: { label: "Report Auditor", grant: "report_auditor:ads" },
  report_contact_reveal: { label: "Report Contact Reviewer", grant: "report_contact_reveal:ads" },
  support_agent: { label: "Support Agent", grant: "support_agent:auth" },
} as const;
type Need = keyof typeof NEEDS;
type Page = { app: "ads" | "billing" | "auth"; needs: readonly Need[] };
const page = (app: Page["app"], ...needs: Need[]): Page => ({ app, needs });

/**
 * PLAN-0224. Every admin page and who may open it. Menus and refused pages in Ads, Billing and Account use this list.
 * It decides nothing: each route keeps its own check, and plan0224-admin-pages.spec.ts fails when the two differ.
 */
export const ADMIN_PAGES = {
  admin_overview: page("ads", "platform_admin", "ads_admin", "ads_reviewer", "ads_manager", "ads_finance", "ads_support", "report_auditor", "report_contact_reveal"),
  moderation: page("ads", "platform_admin", "ads_admin", "ads_reviewer", "ads_manager", "ads_support"),
  admin_website_approvals: page("ads", "platform_admin", "ads_admin", "ads_reviewer"),
  admin_websites: page("ads", "platform_admin", "ads_admin"),
  admin_slots: page("ads", "platform_admin", "ads_admin"),
  admin_adstation: page("ads", "platform_admin", "ads_admin"),
  house_ads: page("ads", "platform_admin", "ads_admin"),
  house_performance: page("ads", "platform_admin", "ads_admin"),
  click_audit: page("ads", "platform_admin", "ads_admin"),
  admin_traffic_quality: page("ads", "platform_admin", "ads_admin", "ads_finance"),
  admin_auction_logs: page("ads", "platform_admin", "ads_admin", "ads_reviewer"),
  admin_campaign_readiness: page("ads", "platform_admin", "ads_admin", "ads_reviewer", "ads_manager", "ads_support"),
  admin_reports: page("ads", "platform_admin", "ads_admin", "ads_finance", "ads_support", "report_auditor", "report_contact_reveal"),
  report_delivery: page("ads", "platform_admin", "ads_admin"),
  report_finance: page("ads", "platform_admin", "ads_finance"),
  report_contacts: page("ads", "platform_admin", "ads_admin", "ads_support", "report_auditor"),
  report_contact_reveal: page("ads", "report_contact_reveal"),
  report_access: page("ads", "platform_admin", "report_auditor"),
  ad_feedback: page("ads", "platform_admin", "ads_admin"),
  admin_rewards_controls: page("ads", "platform_admin", "ads_finance"),
  admin_cfig: page("ads", "platform_admin", "ads_finance"),
  cfig_policies: page("ads", "platform_admin", "ads_finance"),
  cfig_reserve: page("ads", "platform_admin", "ads_finance"),
  admin_env_keys: page("ads", "platform_admin"),
  admin_tests: page("ads", "platform_admin", "ads_admin"),
  billing_admin: page("billing", "platform_admin"),
  security: page("billing", "platform_admin"),
  // These open in Ads or Account, and Account answers them.
  admin_support: page("auth", "platform_admin", "manage_access", "support_agent"),
  deletions: page("auth", "platform_admin", "manage_access", "support_agent"),
  error_monitor: page("auth", "platform_admin", "manage_access"),
  email_templates: page("auth", "platform_admin", "manage_access"),
  platform_access: page("auth", "manage_access"),
  // Not a page: approving, refusing and holding withdrawals in Billing.
  approve_withdrawals: page("billing", "approve_withdrawals"),
} as const satisfies Record<string, Page>;
export type AdminPage = keyof typeof ADMIN_PAGES;

/** The roles that open a page, written role:scope. */
export function pageGrants(id: AdminPage): Grant[] {
  const { app, needs } = ADMIN_PAGES[id] as Page;
  return needs.map((need) => {
    const entry = NEEDS[need];
    return ("grant" in entry ? entry.grant : entry[app]) as Grant;
  });
}
/** "Platform Admin, Ads Administrator or Ads Finance". */
export function pageNeeds(id: AdminPage): string {
  const { needs } = ADMIN_PAGES[id] as Page;
  // Everyone with Manage admin access has Platform Admin, so naming both says nothing more.
  const names = needs.filter((need) => need !== "manage_access" || !needs.includes("platform_admin")).map((need) => NEEDS[need].label as string);
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`;
}
