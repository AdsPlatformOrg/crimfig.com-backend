import { and, eq, isNull, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '@crimfig/database/schema';
import { adsPromoterWebsites, adsSupplyStateHistory, adstationSlots } from '@crimfig/database/schema';
import { lifecycleAfterInstallationCheck } from './installation-evidence';

/** Slots handled in one run. The rest wait for the next run. */
export const CONFIRM_SLOTS_LIMIT = 100;

/**
 * The proof the Check installation button uses: an ad was given to this slot and shown in the last 24 hours.
 * Nobody is watching here, so blocked or suspicious traffic does not count, and the view must belong to an ad
 * given to the same slot and website. Ads are given only on the website's own domain.
 */
const shownInSlot = sql`(EXISTS (
    SELECT 1 FROM ads_interactions i JOIN ads_serves v ON v.id = i.serve_id
    WHERE i.website_id = s.website_id AND i.slot_id = s.id AND i.created_at >= now() - interval '24 hours'
      AND i.type IN ('render', 'impression', 'viewable_impression')
      AND (i.is_valid OR i.invalid_reason = 'HOUSE_OR_SHADOW_NON_BILLABLE')
      AND v.slot_handle = s.slot_tag_id AND v.website_id = s.website_id AND v.served_at >= now() - interval '24 hours'
      AND v.inventory_class <> 'shadow' AND v.delivery_mode = 'normal' AND v.traffic_risk_status = 'normal'
  ) OR (s.slot_type IN ('direct', 'hybrid') AND EXISTS (
    SELECT 1 FROM adstation_ad_events e
    WHERE e.slot_id = s.id AND e.idempotency_key LIKE 'direct:%' AND e.event_type IN ('impression', 'viewable_impression')
      AND e.created_at >= now() - interval '24 hours'
  )))`;

const canConfirm = sql`s.installation_status <> 'verified' AND s.is_active AND s.retired_at IS NULL
  AND s.is_consideration_slot = false AND s.lifecycle_status IN ('testing', 'installation_pending', 'active')
  AND w.is_active AND NOT w.is_suspended AND w.verification_status = 'verified' AND w.verification_expires_at IS NOT NULL
  AND w.policy_status IN ('approved', 'pending_approval', 'testing')
  AND p.is_active AND NOT p.is_suspended`;

const slotAndOwner = sql`adstation_slots s
  JOIN ads_promoter_websites w ON w.id = s.website_id AND w.promoter_id = s.promoter_id
  JOIN ads_promoters p ON p.id = s.promoter_id`;

/**
 * Confirms slots that are already showing ads, so an owner does not have to press Check installation (PLAN-0216).
 * It never pays for earlier views: those ads were free, and their price is fixed when they are given.
 * Each slot is locked and checked again on its own, so a second replica or a button press at the same time is safe.
 */
export async function confirmInstalledSlots(db: NodePgDatabase<typeof schema>, limit = CONFIRM_SLOTS_LIMIT) {
  const waiting = await db.transaction(async tx => {
    await tx.execute(sql`set local statement_timeout='20s'`);
    return tx.execute<{ id: string }>(sql`SELECT s.id FROM ${slotAndOwner} WHERE ${canConfirm} AND ${shownInSlot} ORDER BY s.created_at, s.id LIMIT ${limit}`);
  });
  let confirmed = 0, failed = 0;
  for (const { id } of waiting.rows) {
    try { if (await confirmSlot(db, id)) confirmed++; } catch { failed++; }
  }
  return { found: waiting.rows.length, confirmed, failed };
}

async function confirmSlot(db: NodePgDatabase<typeof schema>, slotId: string): Promise<boolean> {
  return db.transaction(async tx => {
    await tx.execute(sql`set local lock_timeout='5s'`);
    await tx.execute(sql`set local statement_timeout='8s'`);
    // Someone else is changing this slot or website. The next run looks again.
    const [slot] = await tx.select().from(adstationSlots)
      .where(and(eq(adstationSlots.id, slotId), isNull(adstationSlots.retiredAt))).for('update', { skipLocked: true }).limit(1);
    if (!slot) return false;
    const [website] = await tx.select().from(adsPromoterWebsites)
      .where(eq(adsPromoterWebsites.id, slot.websiteId)).for('share', { skipLocked: true }).limit(1);
    if (!website) return false;
    const still = await tx.execute(sql`SELECT 1 FROM ${slotAndOwner} WHERE s.id = ${slotId} AND ${canConfirm} AND ${shownInSlot}`);
    if (!still.rows.length) return false;

    const lifecycleStatus = lifecycleAfterInstallationCheck(slot, website.policyStatus, true);
    const now = new Date();
    // updatedAt stays the same, so an owner who is editing the slot can still save.
    await tx.update(adstationSlots).set({
      installationStatus: 'verified', installationCheckedAt: now, lifecycleStatus,
      installationDiagnostic: `Confirmed automatically: an ad was shown on ${website.domain}.`,
    }).where(eq(adstationSlots.id, slotId));
    const history = { entityType: 'slot', entityId: slotId, actorRole: 'system', reason: 'An ad was shown in this slot' };
    await tx.insert(adsSupplyStateHistory).values([
      { ...history, dimension: 'installation_status', fromState: slot.installationStatus, toState: 'verified' },
      ...(lifecycleStatus !== slot.lifecycleStatus
        ? [{ ...history, dimension: 'lifecycle_status', fromState: slot.lifecycleStatus, toState: lifecycleStatus }] : []),
    ]);
    return true;
  });
}
