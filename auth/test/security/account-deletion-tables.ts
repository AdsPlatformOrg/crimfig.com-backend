/**
 * PLAN-0173. What happens to every table when an account is deleted. A test fails when a table is missing here.
 * Adding a table? If it can hold something about an account owner, add it to a deletion step and to `changed`, or write in the plan why it stays and add it to `kept`.
 */
const list = (names: string) => names.trim().split(/\s+/);
export const DELETION_TABLES = {
  /** A step deletes the rows, or empties the personal fields. */
  changed: list(`
    admin_security_reads analytics_events growth_link_clicks growth_referral_codes growth_referrals growth_share_links notification_preferences user_notifications ads_advertiser_api_keys ads_campaign_category_changes ads_campaign_changes ads_campaign_mutations ads_campaign_submissions ads_campaigns ads_conversions
    ads_creative_stacks ads_creatives ads_embed_run_audits ads_media_asset_locations ads_media_assets ads_moderation_decisions ads_promoter_apps ads_promoter_websites ads_promoters
    ads_reels_consents ads_setup_checks ads_user_table_preferences ads_wordpress_installations adstation_direct_campaigns adstation_slots audit_logs auth_financial_totp_uses
    auth_mfa_attempts auth_mfa_resets auth_security_changes auth_sign_in_email_codes billing_bank_accounts billing_provider_events billing_saved_cards billing_transactions email_news_choices email_news_history
    error_monitor_occurrences individual_profiles mfa_devices oauth_clients organization_members organizations refresh_tokens security_email_outbox support_messages
    support_notification_outbox support_staff_message_reads support_ticket_audit support_tickets user_app_consents users`),
  /** Stays as it is: payment, reward and ad charge records, security history and the case itself. */
  kept: list(`
    account_deletion_cases account_deletion_steps ads_auction_decisions ads_campaign_escrows ads_click_hold_events ads_click_quarantine_cohorts ads_clicks ads_disputes ads_event_assessments
    ads_evidence_records ads_interactions ads_metrics_hourly ads_moderation_claim_events ads_moderation_claims ads_opportunity_reservations ads_placements ads_promoter_earnings
    ads_promoter_penalties ads_promoter_settlement_items ads_publisher_traffic_appeals ads_publisher_traffic_assessments ads_retention_holds ads_rewards_suspension_audit ads_serve_ratings
    ads_serves ads_settlement_carries ads_settlement_claims ads_settlement_rebates ads_supply_state_history ads_traffic_controls adstation_ad_events adstation_direct_campaign_slots
    adstation_terms_acceptances advertiser_achievements advertiser_bonus_campaign_allocations advertiser_bonus_credits advertiser_bonus_ledger advertiser_recognition_awards
    advertiser_recognition_evaluations approval_computer_requests auth_financial_challenges auth_financial_destinations auth_financial_identities auth_financial_identity_audit
    billing_card_returns billing_subscriptions billing_wallets billing_withdrawal_holds billing_withdrawal_refusals billing_withdrawal_requests bonus_promo_impressions
    bonus_promo_promoter_carries cfig_allocations cfig_ledger closed_account_record_views closed_account_records crimfig_geo_targets deferred_reward_entitlements monetization_account_tiers
    monetization_earning_events monetization_settlement_entries platform_admin_silent_alerts platform_role_audit platform_role_change_requests platform_user_role_grants report_access_alerts
    report_access_audit reward_performance_receipts reward_points_correction_observations reward_program_issues reward_recovery_cases rewards_badges rewards_points_balances
    rewards_points_ledger rewards_redemptions reward_claim_waits reward_refill_items
    political_ad_reports political_ads_notices`),
  /** Holds nothing about an account owner. Staff accounts cannot be deleted while they have a role. */
  unrelated: list(`
    admin_action_confirmations ads_cron_job_runs ads_cron_job_state ads_deep_audit_runs ads_house_creatives ads_settlement_batches advertiser_promo_budget approval_computer_job apps
    billing_exchange_rates billing_rate_checks billing_rate_proposals cfig_conversion_reserve cfig_event_reviews cfig_finalizations cfig_period_budgets cfig_policies crimfig_geo_places error_monitor_groups
    error_monitor_ingest_receipts error_monitor_outbox error_monitor_source_actions error_monitor_source_outbox error_monitor_sources monetization_commission_rules monetization_products
    monetization_revenue_policies monetization_tiers platform_operating_reserve platform_reserve_transfers platform_roles program_feature_switch_audit program_feature_switches
    reward_issuance_periods reward_program_allocations reward_reconciliation_approvals reward_reconciliation_reviews rewards_fund rewards_fund_ledger rewards_fund_settings
    rewards_settings_proposals reward_pot_movements reward_pots reward_refill_pauses reward_refill_state`),
};
/** In the code, but no released migration makes them. */
export const NOT_HERE_YET = ['analytics_events', 'growth_link_clicks', 'growth_referral_codes', 'growth_referrals', 'growth_share_links', 'notification_preferences', 'user_notifications'];
