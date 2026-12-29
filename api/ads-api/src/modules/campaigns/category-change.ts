import { and, eq, inArray } from 'drizzle-orm';
import { adsCampaignCategoryChanges as changes } from '@crimfig/database/schema';

/** What an owner sees: the request being reviewed, or the one that was turned down. */
export const currentCategoryStatuses = ['pending', 'pending_manager_approval', 'rejected'] as const;

/** Ends the current request. A full review covers the category too, so restarting one also calls this. */
export async function withdrawCategoryChange(tx: any, campaignId: string) {
  return tx.update(changes).set({ status: 'withdrawn', updatedAt: new Date() })
    .where(and(eq(changes.campaignId, campaignId), inArray(changes.status, [...currentCategoryStatuses]))).returning();
}
