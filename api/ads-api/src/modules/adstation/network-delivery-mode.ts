export const networkDeliveryModes = ['off', 'low', 'medium', 'high', 'full'] as const;
export type NetworkDeliveryMode = typeof networkDeliveryModes[number];

export function isNetworkDeliveryMode(value: unknown): value is NetworkDeliveryMode {
  return networkDeliveryModes.some(mode => mode === value);
}

export function effectiveNetworkDeliveryMode(slotMode: unknown, websiteMode: unknown): NetworkDeliveryMode {
  if (isNetworkDeliveryMode(slotMode)) return slotMode;
  return isNetworkDeliveryMode(websiteMode) ? websiteMode : 'low';
}

export function shouldTryNetwork(mode: NetworkDeliveryMode, hasDirectAd: boolean, behindPace: boolean, bucket: number): boolean {
  if (mode === 'off') return false;
  if (mode === 'full' || !hasDirectAd) return true;
  if (mode === 'low' && behindPace) return false;
  return bucket < { low: 15, medium: 40, high: 75 }[mode];
}
