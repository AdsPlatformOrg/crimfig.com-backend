export const networkDeliveryModes = ['off', 'low', 'medium', 'high', 'full'] as const;
export type NetworkDeliveryMode = typeof networkDeliveryModes[number];

export function isNetworkDeliveryMode(value: unknown): value is NetworkDeliveryMode {
  return networkDeliveryModes.some(mode => mode === value);
}

export function effectiveNetworkDeliveryMode(slotMode: unknown, websiteMode: unknown): NetworkDeliveryMode {
  if (isNetworkDeliveryMode(slotMode)) return slotMode;
  return isNetworkDeliveryMode(websiteMode) ? websiteMode : 'low';
}

/** Slots that may show the owner's sponsor ads. `hybrid` is a Network slot with AdStation switched on. */
export function canShowDirectAds(slotType: unknown): boolean {
  return slotType === 'direct' || slotType === 'hybrid';
}

export interface NetworkSupplySlot {
  id: string;
  websiteId: string;
  slotType: string;
  lifecycleStatus: string;
  isActive: boolean;
  installationStatus: string;
  isConsiderationVerified?: boolean;
  slotDeliveryPreference?: string | null;
  retiredAt?: Date | string | null;
  manualReviewStatus?: string | null;
}

/** Whether the website still supplies the Network, optionally ignoring one slot. */
export function hasNetworkSupply(
  website: { id: string; deliveryPreference?: string | null },
  slots: NetworkSupplySlot[],
  exceptSlotId?: string,
): boolean {
  return slots.some(slot => slot.websiteId === website.id && slot.id !== exceptSlotId &&
    slot.isActive && !slot.retiredAt && slot.lifecycleStatus === 'active' &&
    (slot.installationStatus === 'verified' || slot.isConsiderationVerified === true) &&
    !(slot.slotType === 'direct' && slot.manualReviewStatus === 'rejected') &&
    (!canShowDirectAds(slot.slotType) ||
      effectiveNetworkDeliveryMode(slot.slotDeliveryPreference, website.deliveryPreference) !== 'off'));
}

/** Off is honoured only while another slot supplies the Network. Otherwise Low is the minimum. */
export function resolveNetworkDeliveryMode(
  slot: Pick<NetworkSupplySlot, 'id' | 'slotType' | 'lifecycleStatus' | 'slotDeliveryPreference'>,
  website: { id: string; deliveryPreference?: string | null },
  slots: NetworkSupplySlot[],
): NetworkDeliveryMode {
  const mode = effectiveNetworkDeliveryMode(slot.slotDeliveryPreference, website.deliveryPreference);
  if (mode !== 'off') return mode;
  // A shared slot proves its installation with a Network-side ad before Off can apply.
  if (slot.slotType === 'hybrid' && slot.lifecycleStatus !== 'active') return 'low';
  return hasNetworkSupply(website, slots, slot.id) ? 'off' : 'low';
}

export function shouldTryNetwork(mode: NetworkDeliveryMode, hasDirectAd: boolean, behindPace: boolean, bucket: number): boolean {
  if (mode === 'off') return false;
  if (mode === 'full' || !hasDirectAd) return true;
  if (mode === 'low' && behindPace) return false;
  return bucket < { low: 15, medium: 40, high: 75 }[mode];
}
