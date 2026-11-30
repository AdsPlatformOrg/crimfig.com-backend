import { eq } from 'drizzle-orm';
import { adstationSlots, type AdstationSlot, adsPromoterWebsites } from '@crimfig/database/schema';
import { evaluateDirectSlotReadiness } from '../../../../ads-api/src/modules/adstation/adstation-gating';
import { effectiveNetworkDeliveryMode } from '../../../../ads-api/src/modules/adstation/network-delivery-mode';

export async function supportsPaidNetworkSupply(
  tx: any,
  slot: AdstationSlot,
  site: typeof adsPromoterWebsites.$inferSelect,
): Promise<boolean> {
  if (slot.slotType === 'network' || slot.slotType === 'hybrid') return true;
  if (slot.slotType !== 'direct' || slot.retiredAt ||
      effectiveNetworkDeliveryMode(slot.slotDeliveryPreference, site.deliveryPreference) === 'off') return false;
  const websiteSlots = await tx.select().from(adstationSlots)
    .where(eq(adstationSlots.websiteId, site.id)).for('share');
  return evaluateDirectSlotReadiness(slot, site, websiteSlots).liveEligible;
}
