import { Logger, type Type } from '@nestjs/common';
import { localOnlyLock, stagingOnlyLock } from '@crimfig/shared';

export const PARTNER_LINKS_SWITCH = 'LOCAL_PARTNER_LINKS';
export const MOBILE_ADS_SWITCH = 'STAGING_MOBILE_ADS';

/** Unreleased modules. Deployed servers always get an empty list (PLAN-0217). */
export function localFeatureModules(env: Record<string, string | undefined> = process.env): Type[] {
  const lock = localOnlyLock(PARTNER_LINKS_SWITCH, env);
  if (lock) {
    if (env[PARTNER_LINKS_SWITCH]) new Logger('LocalFeatures').warn(`Partner links stay locked: ${lock}`);
    return [];
  }
  // Loaded only here: the folder is missing from the release image, so nothing may import it directly.
  return [require('./local-only/partner-links/partner-links.module').PartnerLinksModule];
}

/** Ads in mobile apps: a developer's computer or staging, never production (PLAN-0221). */
export function stagingFeatureModules(env: Record<string, string | undefined> = process.env): Type[] {
  const lock = stagingOnlyLock(MOBILE_ADS_SWITCH, env);
  if (!lock) {
    try {
      // Loaded only here: the folder is missing from the production image, so nothing may import it directly.
      return [require('./staging-only/mobile-ads/mobile-ads.module').MobileAdsModule];
    } catch (error) {
      const { code, message } = error as NodeJS.ErrnoException;
      if (code !== 'MODULE_NOT_FOUND' || !message.includes('mobile-ads.module')) throw error;
    }
  }
  if (env[MOBILE_ADS_SWITCH]) new Logger('StagingFeatures').warn(`Mobile ads stay locked: ${lock ?? 'not in this build'}`);
  return [];
}
