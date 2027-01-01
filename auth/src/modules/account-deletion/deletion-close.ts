import { sql } from 'drizzle-orm';
import { DELETION_STEPS, queueSecurityEmail } from '@crimfig/database/schema';
import { movedMoney } from './deletion-checks';
import { DELETION_POLICY as policy } from './deletion-policy';

/** Organizations with nobody else active in them close with the account. */
export const soloOrganizations = (userId: string) => sql`SELECT m.organization_id FROM organization_members m WHERE m.user_id=${userId}::uuid AND m.status='ACTIVE'
  AND NOT EXISTS(SELECT 1 FROM organization_members x WHERE x.organization_id=m.organization_id AND x.user_id<>m.user_id AND x.status='ACTIVE')`;

/** Closes the account at once and saves what is left to do. The caller holds the case and has checked everything in this transaction. */
export async function closeAccount(tx: any, row: { id: string; user_id: string }): Promise<void> {
  const id = sql`${row.user_id}::uuid`, mine = sql`(SELECT id FROM ads_promoters WHERE user_id=${id})`;
  if (await movedMoney(tx, row.user_id)) await tx.execute(sql`INSERT INTO closed_account_records(user_id,case_id,full_name,email,country,owed_usd_cents,keep_until)
    SELECT u.id,${row.id}::uuid,COALESCE(NULLIF(TRIM(p.full_name),''),NULLIF(TRIM(p.display_name),'')),u.email,p.country,GREATEST(COALESCE(w.balance_usd_cents,0),0),clock_timestamp()+${policy.keepYears}::integer*interval '1 year'
    FROM users u LEFT JOIN individual_profiles p ON p.user_id=u.id LEFT JOIN billing_wallets w ON w.user_id=u.id WHERE u.id=${id}`);
  await queueSecurityEmail(tx, { key: `deletion-done:${row.id}`, kind: 'deletion_done', userId: row.user_id });
  for (const change of [
    sql`UPDATE users SET status='DELETED',password_hash=NULL,mfa_enabled=false,updated_at=clock_timestamp() WHERE id=${id}`,
    sql`UPDATE refresh_tokens SET revoked_at=clock_timestamp() WHERE user_id=${id} AND revoked_at IS NULL`,
    sql`UPDATE mfa_devices SET revoked_at=clock_timestamp() WHERE user_id=${id} AND revoked_at IS NULL`,
    sql`UPDATE oauth_clients SET is_active=false,updated_at=clock_timestamp() WHERE owner_user_id=${id}`,
    sql`UPDATE ads_advertiser_api_keys SET revoked_at=clock_timestamp(),updated_at=clock_timestamp() WHERE advertiser_id=${id} AND revoked_at IS NULL`,
    sql`UPDATE ads_promoters SET is_active=false,updated_at=clock_timestamp() WHERE user_id=${id}`,
    sql`UPDATE ads_promoter_websites SET is_active=false,updated_at=clock_timestamp() WHERE promoter_id IN ${mine}`,
    sql`UPDATE ads_promoter_apps SET is_active=false,updated_at=clock_timestamp() WHERE promoter_id IN ${mine}`,
    sql`UPDATE adstation_slots SET is_active=false,updated_at=clock_timestamp() WHERE promoter_id IN ${mine}`,
    sql`UPDATE adstation_direct_campaigns SET status='archived',updated_at=clock_timestamp() WHERE promoter_id IN ${mine}`,
    sql`DELETE FROM ads_wordpress_installations WHERE promoter_id IN ${mine}`,
    sql`UPDATE organizations SET status='DELETED',deleted_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id IN (${soloOrganizations(row.user_id)})`,
  ]) await tx.execute(change);
  for (const [service, steps] of Object.entries(DELETION_STEPS)) for (const step of steps)
    await tx.execute(sql`INSERT INTO account_deletion_steps(case_id,step,service) VALUES(${row.id}::uuid,${step},${service})`);
}
