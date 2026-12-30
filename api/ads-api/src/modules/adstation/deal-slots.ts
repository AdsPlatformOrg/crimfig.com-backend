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

/** Deals that can still show an ad now or later: not past their end date or target. */
export const dealUnfinished = () => sql`((${adstationDirectCampaigns.endsAt} IS NULL OR ${adstationDirectCampaigns.endsAt} > now())
  AND (${adstationDirectCampaigns.targetImpressions} = 0 OR ${adstationDirectCampaigns.deliveredImpressions} < ${adstationDirectCampaigns.targetImpressions}))`;

/** Null means every AdStation slot. Deals saved with one slot have no extra rows. */
export function chosenSlotIds(slotId: string | null, extra: string[]): string[] | null {
  return slotId === null ? null : [...new Set([slotId, ...extra])];
}
