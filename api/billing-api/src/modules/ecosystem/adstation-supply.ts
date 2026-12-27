import { eq } from 'drizzle-orm';
import { adstationSlots, type AdstationSlot, adsPromoterWebsites } from '@crimfig/database/schema';
import { evaluateDirectSlotReadiness } from '../../../../ads-api/src/modules/adstation/adstation-gating';
import { canShowDirectAds, resolveNetworkDeliveryMode } from '../../../../ads-api/src/modules/adstation/network-delivery-mode';

export async function supportsPaidNetworkSupply(
  tx: any,
  slot: AdstationSlot,
  site: typeof adsPromoterWebsites.$inferSelect,
): Promise<boolean> {
  if (slot.slotType === 'network') return true;
  if (!canShowDirectAds(slot.slotType) || slot.retiredAt) return false;
  // Staff rejection stops a Direct-only slot. A shared slot still supplies Network ads.
  if (slot.slotType === 'direct' && !evaluateDirectSlotReadiness(slot, site).liveEligible) return false;
  const websiteSlots = await tx.select().from(adstationSlots)
    .where(eq(adstationSlots.websiteId, site.id)).for('share');
  return resolveNetworkDeliveryMode(slot, site, websiteSlots) !== 'off';
}
