import { sql } from 'drizzle-orm';
import { deletionChange, DeletionStepError, type DeletionWork } from '@crimfig/database/schema';

const rows = (r: any): any[] => r.rows ?? r;
const each = (changes: (userId: string) => ReturnType<typeof sql>[]): DeletionWork => job => deletionChange(job, async tx => { for (const change of changes(job.userId)) await tx.execute(change); });
const campaignsOf = (userId: string) => sql`(SELECT id FROM ads_campaigns WHERE advertiser_id=${userId}::uuid)`, publisherOf = (userId: string) => sql`(SELECT id FROM ads_promoters WHERE user_id=${userId}::uuid)`;
/** What Ads deletes. Rows that prove a charge stay, without names, words, links or pictures. */
export const adsDeletionSteps = (removeFile: (key: string, providers: string[]) => Promise<void>): Record<string, DeletionWork> => ({
  /** The file goes first. If storage does not confirm, the record stays so it can be tried again. */
  async files(job) {
    for (const asset of rows(await job.db.execute(sql`SELECT a.id,a.storage_key,a.primary_provider,COALESCE((SELECT jsonb_agg(jsonb_build_object('key',l.storage_key,'provider',l.provider)) FROM ads_media_asset_locations l WHERE l.asset_id=a.id),'[]'::jsonb) AS copies
      FROM ads_media_assets a WHERE a.owner_id=${job.userId}::uuid AND a.storage_key<>'deleted/'||a.id ORDER BY a.id`))) {
      await deletionChange(job, async () => undefined);
      const copies = [{ key: asset.storage_key, provider: asset.primary_provider }, ...asset.copies] as { key: string; provider: string }[];
      try { for (const key of new Set(copies.map(copy => copy.key))) await removeFile(key, copies.filter(copy => copy.key === key).map(copy => copy.provider)); }
      catch { throw new DeletionStepError('STORAGE_NOT_CONFIRMED'); }
      await deletionChange(job, async tx => {
        await tx.execute(sql`DELETE FROM ads_media_asset_locations WHERE asset_id=${asset.id}::uuid`);
        await tx.execute(sql`UPDATE ads_media_assets SET status='deleted',storage_key='deleted/'||id,cdn_url='',thumbnail_url=NULL,preparation=NULL,sha256='',updated_at=clock_timestamp() WHERE id=${asset.id}::uuid`);
      });
    }
  },
  async campaigns(job) {
    await deletionChange(job, async tx => {
      const mine = campaignsOf(job.userId);
      if (rows(await tx.execute(sql`SELECT 1 FROM ads_retention_holds WHERE active AND campaign_id IN ${mine} LIMIT 1`)).length) throw new DeletionStepError('LEGAL_HOLD');
      for (const change of [
        sql`UPDATE ads_creatives SET headline=NULL,body_text=NULL,cta_text=NULL,destination_url='',image_url=NULL,video_url=NULL,poster_url=NULL,media_asset_id=NULL,rejection_reason=NULL,status='archived',updated_at=clock_timestamp() WHERE campaign_id IN ${mine}`,
        sql`UPDATE ads_creative_stacks SET name='Deleted',rejection_reason=NULL,updated_at=clock_timestamp() WHERE campaign_id IN ${mine}`,
        // The same shape the 365-day clean-up leaves: the fingerprint stays, the words go.
        sql`UPDATE ads_campaign_changes SET before_snapshot=jsonb_build_object('retainedHash',before_hash,'purged',true),after_snapshot=jsonb_build_object('retainedHash',after_hash,'purged',true),purged_at=clock_timestamp() WHERE campaign_id IN ${mine} AND purged_at IS NULL`,
        sql`UPDATE ads_campaign_submissions SET snapshot=jsonb_build_object('retainedHash',snapshot_hash,'purged',true),purged_at=clock_timestamp() WHERE campaign_id IN ${mine} AND purged_at IS NULL`,
        sql`UPDATE ads_campaign_mutations SET result=jsonb_build_object('archived',true),purged_at=clock_timestamp() WHERE campaign_id IN ${mine} AND purged_at IS NULL`,
        sql`UPDATE ads_moderation_decisions SET note=NULL,advertiser_note=NULL,internal_note=NULL WHERE submission_id IN (SELECT id FROM ads_campaign_submissions WHERE campaign_id IN ${mine}) OR target_id IN ${mine} OR target_id IN (SELECT id FROM ads_creatives WHERE campaign_id IN ${mine})`,
        sql`UPDATE ads_campaign_category_changes SET advertiser_note=NULL WHERE campaign_id IN ${mine}`,
        sql`UPDATE ads_conversions SET order_id=NULL,metadata=NULL WHERE advertiser_id=${job.userId}::uuid`,
        sql`DELETE FROM ads_advertiser_api_keys WHERE advertiser_id=${job.userId}::uuid`, sql`DELETE FROM ads_user_table_preferences WHERE user_id=${job.userId}::uuid`,
        sql`UPDATE ads_campaigns SET title='Deleted',description=NULL,updated_at=clock_timestamp() WHERE advertiser_id=${job.userId}::uuid`,
      ]) await tx.execute(change);
    });
  },
  publisher: each(userId => {
    const mine = publisherOf(userId);
    return [
      sql`DELETE FROM ads_wordpress_installations WHERE promoter_id IN ${mine}`, sql`DELETE FROM ads_setup_checks WHERE promoter_id IN ${mine}`, sql`DELETE FROM ads_reels_consents WHERE promoter_id IN ${mine}`,
      sql`UPDATE ads_embed_run_audits SET domain=NULL,bundle_id=NULL,ip_address=NULL,user_agent=NULL,referrer=NULL WHERE promoter_id IN ${mine}`,
      sql`UPDATE adstation_direct_campaigns SET client_name='Deleted',campaign_title='Deleted',destination_url='',headline=NULL,image_url=NULL,video_url=NULL,media_asset_id=NULL,updated_at=clock_timestamp() WHERE promoter_id IN ${mine}`,
      sql`UPDATE adstation_slots SET name='Deleted',review_reason=NULL,installation_diagnostic=NULL,updated_at=clock_timestamp() WHERE promoter_id IN ${mine}`,
      sql`UPDATE ads_promoter_websites SET url='',domain='',verification_token='',verification_status='revoked',verification_error_message=NULL,review_note=NULL,suspension_reason=NULL,updated_at=clock_timestamp() WHERE promoter_id IN ${mine}`,
      sql`UPDATE ads_promoter_apps SET app_name='Deleted',bundle_id='',store_url=NULL,verification_status='revoked',updated_at=clock_timestamp() WHERE promoter_id IN ${mine}`,
      sql`UPDATE ads_promoters SET display_name=NULL,bio=NULL,suspension_reason=NULL,updated_at=clock_timestamp() WHERE user_id=${userId}::uuid`,
    ];
  }),
});
