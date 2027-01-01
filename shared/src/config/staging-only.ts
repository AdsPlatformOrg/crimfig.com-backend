import { createHash } from 'node:crypto';
import { localOnlyLock } from './local-only';

/**
 * Unreleased features in `staging-only` folders (PLAN-0221) load on a developer's own computer or on staging.
 * Production refuses them even if one setting is wrong: the name and the ID of the Railway environment must both
 * match, the production image has no such folder, and its database has no staging mark.
 */
type Env = Record<string, string | undefined>;
const STAGING_ID_SHA256 = '0102cd7a566d5d7c9af4fbe66a91a0e5482a512fff398575f1e73bf764f6ae67';

export function isStagingEnvironment(env: Env = process.env, stagingId = STAGING_ID_SHA256): boolean {
  return env.RAILWAY_ENVIRONMENT_NAME === 'staging' &&
    createHash('sha256').update(env.RAILWAY_ENVIRONMENT_ID ?? '').digest('hex') === stagingId &&
    ['', 'staging'].includes((env.APP_ENV ?? '').trim().toLowerCase());
}

/** Why the feature is locked, or null when it may load. */
export function stagingOnlyLock(switchName: string, env: Env = process.env, stagingId = STAGING_ID_SHA256): string | null {
  if (env[switchName] !== 'true') return 'switched off';
  const notLocal = localOnlyLock(switchName, env);
  return notLocal === null || isStagingEnvironment(env, stagingId) ? null : 'not staging, and ' + notLocal;
}
