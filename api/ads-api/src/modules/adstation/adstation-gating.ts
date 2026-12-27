export type DirectSlotDisplayStatus =
  | 'Draft'
  | 'Website Approval Needed'
  | 'Ready to Go Live'
  | 'Live'
  | 'Paused'
  | 'Rejected';

export interface DirectSlotGatingInput {
  id: string;
  websiteId: string;
  slotType: string;
  lifecycleStatus: string;
  isActive: boolean;
  policyRevision: number;
  manualReviewStatus?: string | null;
  approvedRevision?: number | null;
  reviewReason?: string | null;
}

export interface WebsiteGatingInput {
  id: string;
  isActive: boolean;
  isSuspended: boolean;
  verificationStatus: string;
  verificationExpiresAt: Date | string | null;
  policyStatus: string;
}

export interface DirectSlotReadinessEvaluation {
  /** Kept for released clients: the website may supply ads. */
  networkActiveOnWebsite: boolean;
  /** Kept for released clients: staff have not blocked sponsor ads. */
  manualReviewApprovedOnCurrentRevision: boolean;
  liveEligible: boolean;
  displayStatus: DirectSlotDisplayStatus;
  blockerReasons: string[];
}

export function isWebsiteEligibleForAdNetwork(
  website: WebsiteGatingInput | null | undefined,
  _now: Date = new Date(),
): boolean {
  if (!website) return false;
  if (!website.isActive || website.isSuspended) return false;
  if (website.verificationStatus !== 'verified') return false;
  if (!website.verificationExpiresAt) return false;
  const expiresAt =
    website.verificationExpiresAt instanceof Date
      ? website.verificationExpiresAt
      : new Date(website.verificationExpiresAt);
  if (Number.isNaN(expiresAt.getTime())) return false;
  return website.policyStatus === 'approved';
}

/** PLAN-0182: website approval covers its slots. A staff rejection still blocks sponsor ads. */
export function evaluateDirectSlotReadiness(
  slot: DirectSlotGatingInput,
  website: WebsiteGatingInput | null | undefined,
  now: Date = new Date(),
): DirectSlotReadinessEvaluation {
  const websiteEligible = isWebsiteEligibleForAdNetwork(website, now);
  const rejected = slot.manualReviewStatus === 'rejected';
  const liveEligible = websiteEligible && !rejected;

  const blockerReasons: string[] = [];
  if (!websiteEligible) blockerReasons.push('Website ownership and approval are required before sponsor ads can show.');
  if (rejected) blockerReasons.push(slot.reviewReason || 'Crimfig staff blocked sponsor ads in this slot.');

  let displayStatus: DirectSlotDisplayStatus;
  if (rejected) displayStatus = 'Rejected';
  else if (slot.lifecycleStatus === 'draft') displayStatus = 'Draft';
  else if (['paused', 'disabled', 'suspended'].includes(slot.lifecycleStatus)) displayStatus = 'Paused';
  else if (!websiteEligible) displayStatus = 'Website Approval Needed';
  else displayStatus = slot.lifecycleStatus === 'active' ? 'Live' : 'Ready to Go Live';

  return {
    networkActiveOnWebsite: websiteEligible,
    manualReviewApprovedOnCurrentRevision: !rejected,
    liveEligible,
    displayStatus,
    blockerReasons,
  };
}
