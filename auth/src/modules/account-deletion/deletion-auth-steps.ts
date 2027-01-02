import { randomUUID } from 'crypto';
import { sql } from 'drizzle-orm';
import { removeFromNews } from '../email-news/email-news.store';
import { deletionChange, queueSecurityEmail, type DeletionWork } from '@crimfig/database/schema';

const each = (changes: (userId: string) => ReturnType<typeof sql>[]): DeletionWork => job => deletionChange(job, async tx => { for (const change of changes(job.userId)) await tx.execute(change); });
/** Ends with this until the row itself is removed. `.invalid` can never receive mail. */
export const DELETED_EMAIL_DOMAIN = '@deleted.invalid';

/** The code uses these tables but no migration makes them, so a database may not have them. Cleared wherever they exist. Order matters: clicks are found through the codes. */
const UNMIGRATED: readonly [table: string, needs: string[], change: (user: ReturnType<typeof sql>) => ReturnType<typeof sql>][] = [
  ['growth_link_clicks', ['growth_referral_codes'], user => sql`DELETE FROM growth_link_clicks WHERE code IN (SELECT code FROM growth_referral_codes WHERE user_id=${user})`],
  ['growth_link_clicks', ['growth_share_links'], user => sql`DELETE FROM growth_link_clicks WHERE code IN (SELECT share_code FROM growth_share_links WHERE user_id=${user})`],
  // The other person's referral record stays, without this person's device, address or named code.
  ['growth_referrals', [], user => sql`UPDATE growth_referrals SET device_fingerprint_hash=NULL,signup_ip=NULL,rejection_reason=NULL WHERE referee_id=${user}`],
  ['growth_referrals', [], user => sql`UPDATE growth_referrals SET referral_code='deleted' WHERE referrer_id=${user}`],
  ...['growth_referral_codes', 'growth_share_links', 'user_notifications', 'notification_preferences', 'analytics_events'].map(table => [table, [], (user: ReturnType<typeof sql>) => sql`DELETE FROM ${sql.identifier(table)} WHERE user_id=${user}`] as [string, string[], any]),
];

/** What Auth deletes. Each step can run again with the same result. */
export const AUTH_DELETION_STEPS: Record<string, DeletionWork> = {
  sign_in: each(userId => [
    sql`DELETE FROM auth_financial_totp_uses WHERE device_id IN (SELECT id FROM mfa_devices WHERE user_id=${userId}::uuid)`,
    ...['mfa_devices', 'refresh_tokens', 'auth_mfa_attempts', 'auth_mfa_resets', 'auth_sign_in_email_codes', 'user_app_consents', 'admin_security_reads'].map(table => sql`DELETE FROM ${sql.identifier(table)} WHERE user_id=${userId}::uuid`),
    sql`UPDATE oauth_clients SET name='Deleted',client_secret_hash=NULL,redirect_uris='[]',logo_url=NULL,website_url=NULL,privacy_policy_url=NULL,terms_of_service_url=NULL,updated_at=clock_timestamp() WHERE owner_user_id=${userId}::uuid`,
  ]),
  profile: each(userId => {
    // Closed with the account; nobody else was active in these.
    const closed = sql`(SELECT m.organization_id FROM organization_members m JOIN organizations o ON o.id=m.organization_id WHERE m.user_id=${userId}::uuid AND o.status='DELETED')`;
    return [
      sql`DELETE FROM individual_profiles WHERE user_id=${userId}::uuid`,
      sql`UPDATE users SET phone=NULL,is_phone_verified=false,preferred_locale='en',last_login_at=NULL,last_activity_at=NULL,avatar_preset_id=NULL,avatar_updated_at=NULL,updated_at=clock_timestamp() WHERE id=${userId}::uuid`,
      sql`UPDATE organizations SET name='Deleted',slug='deleted-'||id,description=NULL,logo_url=NULL,website=NULL,country=NULL,updated_at=clock_timestamp() WHERE id IN ${closed}`,
      sql`DELETE FROM organization_members WHERE organization_id IN ${closed} OR user_id=${userId}::uuid`,
    ];
  }),
  // Billing tickets stay with the payment records they explain.
  support: each(userId => {
    const tickets = sql`(SELECT id FROM support_tickets WHERE user_id=${userId}::uuid AND category<>'billing')`;
    return [
      sql`DELETE FROM support_notification_outbox WHERE ticket_id IN ${tickets}`, sql`DELETE FROM support_ticket_audit WHERE ticket_id IN ${tickets}`,
      sql`DELETE FROM support_staff_message_reads WHERE message_id IN (SELECT id FROM support_messages WHERE ticket_id IN ${tickets})`,
      sql`DELETE FROM support_messages WHERE ticket_id IN ${tickets}`, sql`DELETE FROM support_tickets WHERE user_id=${userId}::uuid AND category<>'billing'`,
    ];
  }),
  activity: job => deletionChange(job, async tx => {
    const userId = job.userId;
    for (const change of [
      sql`UPDATE audit_logs SET user_id=NULL,resource_id=NULL,ip_address=NULL,user_agent=NULL,metadata=NULL WHERE user_id=${userId}::uuid`,
      sql`UPDATE error_monitor_occurrences SET actor_user_id=NULL,device_type=NULL,country_code=NULL,sanitized_context='{}'::jsonb,diagnostics=NULL WHERE actor_user_id=${userId}::uuid`,
    ]) await tx.execute(change);
    for (const [table, needs, change] of UNMIGRATED) {
      const found = await tx.execute(sql`SELECT bool_and(to_regclass('public.'||name) IS NOT NULL) AS ok FROM unnest(string_to_array(${[table, ...needs].join(',')},',')) AS name`);
      if ((found.rows[0] as { ok: boolean }).ok) await tx.execute(change(sql`${userId}::uuid`));
    }
  }),
  /** Needs the address, so it runs before the last step. */
  newsletter: job => removeFromNews(job),
  /** Last. Every other step and our last email are finished, so the address can go and the case can close. */
  address: job => deletionChange(job, async tx => {
    const user = sql`${job.userId}::uuid`;
    for (const change of [
      sql`UPDATE users SET email=${`${randomUUID()}${DELETED_EMAIL_DOMAIN}`},is_email_verified=false,updated_at=clock_timestamp() WHERE id=${user}`,
      sql`DELETE FROM security_email_outbox WHERE user_id=${user}`,
      // Review emails to staff name the campaign or website.
      sql`UPDATE security_email_outbox SET detail='{}'::jsonb WHERE state IN ('sent','failed') AND (detail->>'campaignId' IN (SELECT id::text FROM ads_campaigns WHERE advertiser_id=${user})
        OR detail->>'websiteId' IN (SELECT w.id::text FROM ads_promoter_websites w JOIN ads_promoters p ON p.id=w.promoter_id WHERE p.user_id=${user}))`,
      // The database writes this row whenever the address changes, so it goes after that.
      sql`DELETE FROM auth_security_changes WHERE user_id=${user}`,
      sql`UPDATE account_deletion_steps SET state='done',done_at=clock_timestamp(),last_error_code=NULL,lease_token=NULL WHERE case_id=${job.caseId}::uuid AND step='address'`,
      sql`UPDATE account_deletion_cases SET state='done',finished_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=${job.caseId}::uuid`,
    ]) await tx.execute(change);
    // Kept outside the database, so a restored backup can be cleaned again.
    await queueSecurityEmail(tx, { key: `deletion-recorded:${job.caseId}`, kind: 'deletion_recorded', userId: null, detail: { accountId: job.userId } });
  }),
};
