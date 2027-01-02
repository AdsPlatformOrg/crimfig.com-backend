import { sql } from 'drizzle-orm';
import { getTableConfig } from 'drizzle-orm/pg-core';
import * as schema from './index';

export type ReleaseService = 'ads' | 'billing' | 'auth';

const tableNames: Record<ReleaseService, string[]> = {
  ads: [
    'users', 'platform_roles', 'platform_user_role_grants', 'platform_role_change_requests', 'platform_role_audit', 'ads_campaigns', 'ads_creative_stacks', 'ads_creatives', 'ads_house_creatives',
    'ads_promoters', 'ads_promoter_websites', 'ads_placements', 'adstation_slots',
    'ads_serves', 'ads_interactions', 'ads_clicks', 'ads_opportunity_reservations',
    'ads_auction_decisions', 'ads_event_assessments', 'ads_evidence_records',
    'ads_publisher_traffic_assessments', 'ads_click_quarantine_cohorts', 'ads_click_hold_events',
    'advertiser_achievements', 'advertiser_recognition_awards', 'advertiser_recognition_evaluations',
    'billing_wallets', 'billing_transactions', 'billing_provider_events', 'ads_campaign_escrows',
    'ads_settlement_claims', 'ads_settlement_batches', 'ads_promoter_settlement_items',
    'ads_moderation_decisions', 'ads_campaign_category_changes', 'ads_settlement_rebates',
    'program_feature_switches', 'program_feature_switch_audit', 'platform_operating_reserve',
    'platform_reserve_transfers', 'advertiser_bonus_credits', 'advertiser_bonus_ledger',
    'platform_admin_silent_alerts', 'bonus_promo_impressions', 'admin_action_confirmations', 'approval_computer_requests', 'approval_computer_job',
    'reward_pots', 'reward_refill_state', 'reward_refill_items', 'reward_pot_movements', 'reward_refill_pauses', 'reward_claim_waits', 'rewards_settings_proposals',
  ],
  billing: [
    'users', 'platform_roles', 'platform_user_role_grants', 'billing_wallets', 'billing_transactions', 'billing_exchange_rates',
    'billing_subscriptions', 'billing_provider_events', 'billing_bank_accounts',
    'billing_withdrawal_requests', 'ads_campaigns', 'ads_campaign_escrows',
    'ads_opportunity_reservations', 'ads_settlement_claims', 'ads_settlement_batches',
    'ads_settlement_carries', 'ads_promoter_settlement_items',
    'ads_click_quarantine_cohorts', 'ads_click_hold_events', 'admin_security_reads', 'billing_rate_checks', 'billing_withdrawal_holds', 'billing_card_returns', 'admin_action_confirmations', 'billing_rate_proposals', 'auth_financial_identities',
    'reward_pots', 'reward_refill_state', 'reward_refill_items', 'reward_pot_movements', 'reward_claim_waits',
  ],
  auth: [
    'users', 'platform_roles', 'platform_user_role_grants', 'platform_role_change_requests', 'platform_role_audit', 'individual_profiles', 'organizations', 'organization_members',
    'apps', 'user_app_consents', 'mfa_devices', 'oauth_clients', 'refresh_tokens', 'auth_sign_in_email_codes',
    'admin_action_confirmations', 'approval_computer_requests', 'approval_computer_job', 'account_deletion_cases', 'account_deletion_steps', 'closed_account_records', 'closed_account_record_views',
  ],
};

// A service does not start until every table and column listed here exists.
// Apply a new migration to an environment before merging or releasing the code that needs it.
export async function requireServiceSchema(
  db: { execute: (query: any) => Promise<any> },
  service: ReleaseService,
) {
  const required = Object.values(schema).flatMap(value => {
    try {
      const table = getTableConfig(value as any);
      return tableNames[service].includes(table.name) ? [table] : [];
    } catch { return []; }
  });
  if (required.length !== tableNames[service].length) throw new Error('Release schema manifest is incomplete');
  const result = await db.execute(sql`
    select table_name, column_name, udt_name from information_schema.columns
    where table_schema = 'public'
  `);
  const actual = new Map<string, string>((result.rows ?? result).map((row: any) =>
    [row.table_name + '.' + row.column_name, row.udt_name]));
  const types: Record<string, string> = {
    'character varying': 'varchar', varchar: 'varchar', integer: 'int4',
    bigint: 'int8', smallint: 'int2', boolean: 'bool', serial: 'int4', bigserial: 'int8',
    'timestamp with time zone': 'timestamptz', timestamp: 'timestamp',
    'double precision': 'float8', real: 'float4', numeric: 'numeric',
  };
  for (const table of required) {
    for (const column of table.columns) {
      const found = actual.get(table.name + '.' + column.name);
      if (!found) throw new Error('Required service schema unavailable');
      const type = column.getSQLType().replace(/\(\d+(?:,\s*\d+)?\)/g, '').replace(/"/g, '');
      const expected = type.endsWith('[]') ? '_' + (types[type.slice(0, -2)] ?? type.slice(0, -2)) : types[type] ?? type;
      if (found !== expected) throw new Error('Required service schema incompatible: ' + table.name + '.' + column.name + ' expected ' + expected + ' received ' + found);
    }
  }
  const enums = await db.execute(sql`
    select t.typname as name, e.enumlabel as value
    from pg_type t join pg_enum e on e.enumtypid = t.oid
    join pg_namespace n on n.oid = t.typnamespace where n.nspname = 'public'
  `);
  const enumValues = new Set((enums.rows ?? enums).map((row: any) => row.name + ':' + row.value));
  for (const table of required) {
    for (const column of table.columns) {
      const definition = (column as any).enum;
      if (definition) {
        for (const value of definition.enumValues) {
          if (!enumValues.has(definition.enumName + ':' + value)) throw new Error('Required service enum unavailable');
        }
      }
    }
  }
  const indexes = await db.execute(sql`
    select c.relname as name, t.relname as table_name from pg_index i
    join pg_class c on c.oid = i.indexrelid join pg_class t on t.oid = i.indrelid
    join pg_namespace n on n.oid = t.relnamespace
    where n.nspname = 'public' and i.indisvalid and i.indisready
  `);
  const availableIndexes = new Set((indexes.rows ?? indexes).map((row: any) => row.table_name + ':' + row.name));
  for (const table of required) {
    for (const index of table.indexes) {
      if (!availableIndexes.has(table.name + ':' + index.config.name)) throw new Error('Required service index unavailable');
    }
  }
}
