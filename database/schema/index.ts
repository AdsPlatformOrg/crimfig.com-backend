/**
 * Crimfig Database Schema — Central Export
 *
 * Import from here in drizzle.config.ts and in application code.
 * Never import individual schema files directly in application code —
 * always use this index to keep imports stable.
 *
 * ─── Ecosystem Naming Conventions ───
 * 1. Shared / Core Infrastructure: Common names (users, individual_profiles, organizations, etc.)
 * 2. App-Specific Services: Explicitly prefixed (billing_*, ads_*, chat_*, reels_*, stream_*)
 * 3. Any new tables must be checked against this file to prevent name and enum collisions.
 */

// ─── Core Auth & Identity ──────────────────────────────────────────────────────
export * from './users';
export * from './platform_access';
export * from './individual_profiles';
export * from './organizations';
export * from './organization_members';
export * from './apps';
export * from './user_app_consents';
export * from './mfa_devices';
export * from './oauth_clients';
export * from './refresh_tokens';
export * from './audit_logs';

// ─── Billing ──────────────────────────────────────────────────────────────────
export * from './billing_exchange_rates';
export * from './billing_wallets';
export * from './billing_saved_cards';
export * from './billing_transactions';
export * from './billing_subscriptions';
export * from './billing_provider_events';
export * from './billing_bank_accounts';
export * from './billing_withdrawal_requests';
export * from './billing_card_returns';

// ─── Ads Platform ─────────────────────────────────────────────────────────────
export * from './ads_campaigns';
export * from './ads_creative_stacks';
export * from './ads_creatives';
export * from './ads_house_creatives';
export * from './crimfig_geo';
export * from './ads_promoters';                // includes: adsPromoters, adsPromoterWebsites, adsPromoterApps, adsPlacements
export * from './ads_interactions';             // includes: adsInteractions, adsPromoterEarnings, adsReelsConsents, adsEmbedRunAudits
export * from './ads_traffic_quality';          // PLAN-0111 / PLAN-0190: traffic report, held clicks, appeals
export * from './ads_user_table_preferences';   // includes: adsUserTablePreferences
export * from './ads_metrics_hourly';           // includes: adsMetricsHourly
export * from './ads_campaign_escrows';          // includes: adsCampaignEscrows
export * from './ads_settlement_batches';        // includes: adsSettlementBatches, adsPromoterSettlementItems
export * from './ads_serves_and_assets';         // includes: adsMediaAssets, adsServes, adsModerationDecisions
export * from './ads_conversions';               // includes: adsClicks, adsConversions, adsAdvertiserApiKeys
export * from './ads_disputes';                  // includes: adsDisputes, disputeRoleEnum, disputeStatusEnum

// ─── Shared Ecosystem Monetization ───────────────────────────────────────────
export * from './monetization';                 // includes: monetizationProducts, monetizationTiers, monetizationRevenuePolicies, monetizationAccountTiers, monetizationEarningEvents, monetizationSettlementEntries, monetizationCommissionRules

export * from './ads_settlement_claims';

// ─── Growth, Rewards & Analytics (PLAN-0008 / PLAN-0016) ────────────────────────
export * from './rewards_fund';
export * from './rewards_points';
export * from './growth_referrals';
export * from './analytics_events';

// ─── Support & Notifications (PLAN-0011) ────────────────────────────────────────
export * from './support_tickets';
export * from './notifications';

// ─── AdStation & Advertiser Milestones (PLAN-0017 / PLAN-0018) ───────────────────
export * from './adstation';
export * from './advertiser_achievements';
export * from './advertiser_recognition';

export * from './ads_campaign_workflow';
export * from './ads_supply_and_auction';
export * from './error_monitor';
export * from './ad_delivery_authority';
export * from './financial_authorization';

export * from './cfig';

export * from './reward_programs';

export * from './moderation_claims';
export * from './ads_campaign_category_changes';

export * from './ads_cron_scheduler';

export * from './service-readiness';

export * from './program_controls';

export * from './mfa_recovery';
export * from './security_emails';
export * from './approval_computers';
export * from './account_deletion';
export * from './account_deletion_steps';
export * from './email_news';
export * from './reward_pots';
export * from './error_monitor_settings';
