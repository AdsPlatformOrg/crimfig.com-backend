import { adstationDirectCampaigns, adstationDirectCampaignSlots } from '@crimfig/database/schema';
import { eq, isNull, or, sql } from 'drizzle-orm';

/** Deals that name this slot, alone or among several. */
export const dealChoosesSlot = (slotId: string) => or(
  eq(adstationDirectCampaigns.slotId, slotId),
  sql`(${adstationDirectCampaigns.slotId} IS NOT NULL AND EXISTS (SELECT 1 FROM ${adstationDirectCampaignSlots}
    WHERE ${adstationDirectCampaignSlots.directCampaignId} = ${adstationDirectCampaigns.id}
      AND ${adstationDirectCampaignSlots.slotId} = ${slotId}))`,
);

/** Deals that may show in this slot, including those that run in every AdStation slot. */
export const dealRunsInSlot = (slotId: string) => or(isNull(adstationDirectCampaigns.slotId), dealChoosesSlot(slotId));

/** Null means every AdStation slot. Deals saved with one slot have no extra rows. */
export function chosenSlotIds(slotId: string | null, extra: string[]): string[] | null {
  return slotId === null ? null : [...new Set([slotId, ...extra])];
}
