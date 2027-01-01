import { stagingOnlyLock } from './staging-only';

/**
 * The one check for which ad types are open (PLAN-0230). Ads and Billing both use it.
 * Pictures are always open. Text and video work only on a developer's computer or on staging, whatever a production
 * setting says. Opening a type to customers is a code change here, approved by JED.
 */
export type AdCreativeType = 'image' | 'text' | 'video';
const SWITCHES = { text: 'ADS_PUBLISHER_TEXT_DELIVERY_ENABLED', video: 'CREATIVE_VIDEO_AUTHORING_ENABLED' } as const;

export function adTypeOpen(type: string, env: Record<string, string | undefined> = process.env): boolean {
  if (type === 'image') return true;
  return (type === 'text' || type === 'video') && stagingOnlyLock(SWITCHES[type], env) === null;
}

export function openAdTypes(env: Record<string, string | undefined> = process.env): AdCreativeType[] {
  return (['image', 'text', 'video'] as const).filter(type => adTypeOpen(type, env));
}
