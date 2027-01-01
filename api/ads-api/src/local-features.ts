import { Logger, type Type } from '@nestjs/common';
import { localOnlyLock } from '@crimfig/shared';

export const PARTNER_LINKS_SWITCH = 'LOCAL_PARTNER_LINKS';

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
