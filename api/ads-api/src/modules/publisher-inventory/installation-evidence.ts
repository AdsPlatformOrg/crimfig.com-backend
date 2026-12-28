import { and, eq, gte, inArray, like, sql } from 'drizzle-orm';
import { adstationAdEvents } from '@crimfig/database/schema';
import { canShowDirectAds } from '../adstation/network-delivery-mode';

/** Sponsor ads shown through signed delivery tokens. Owner-reported events are not evidence. */
export async function countDirectRenders(tx: any, slotId: string, since: Date): Promise<number> {
  const [row] = await tx.select({ count: sql<number>`count(*)::int` }).from(adstationAdEvents).where(and(
    eq(adstationAdEvents.slotId, slotId),
    like(adstationAdEvents.idempotencyKey, 'direct:%'),
    inArray(adstationAdEvents.eventType, ['impression', 'viewable_impression']),
    gte(adstationAdEvents.createdAt, since),
  ));
  return row?.count ?? 0;
}

export function lifecycleAfterInstallationCheck(
  slot: { slotType: string; lifecycleStatus: string; manualReviewStatus?: string | null },
  websitePolicy: string,
  isInstalled: boolean,
): string {
  if (['suspended', 'paused', 'disabled', 'draft'].includes(slot.lifecycleStatus)) return slot.lifecycleStatus;
  // A quiet day is not proof of removal, so it must not stop sponsor ads.
  if (!isInstalled) return canShowDirectAds(slot.slotType) && slot.lifecycleStatus === 'active' ? 'active' : 'testing';
  if (slot.slotType === 'direct' && slot.manualReviewStatus === 'rejected') return 'testing';
  return websitePolicy === 'approved' ? 'active' : 'testing';
}
