/**
 * Unreleased features live in `local-only` folders (PLAN-0217). They load only on a developer's own computer.
 * Every check must pass, and anything missing or unclear means locked. No deployment setting can open this,
 * because deployments always carry RAILWAY_ values and a remote database, and the release image has no such folder.
 */
type Env = Record<string, string | undefined>;
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]', '::1'];

export function isLocalDatabase(env: Env = process.env): boolean {
  if (!env.DATABASE_URL) return LOCAL_HOSTS.includes(env.DB_HOST ?? '');
  try {
    const url = new URL(env.DATABASE_URL);
    // "?host=" replaces the host in the address, so an address that uses it is not trusted.
    return ['postgres:', 'postgresql:'].includes(url.protocol) && LOCAL_HOSTS.includes(url.hostname) &&
      ![...url.searchParams.keys()].some(key => /host/i.test(key));
  } catch {
    return false;
  }
}

/** Why the feature is locked, or null when it may load. */
export function localOnlyLock(switchName: string, env: Env = process.env): string | null {
  if (env[switchName] !== 'true') return 'switched off';
  if (env.NODE_ENV !== 'development' && env.NODE_ENV !== 'test') return 'NODE_ENV is not development or test';
  if (Object.keys(env).some(key => /^RAILWAY_/i.test(key))) return 'running on Railway';
  if (['staging', 'production'].includes((env.APP_ENV ?? '').trim().toLowerCase())) return 'APP_ENV is a deployment';
  if (!isLocalDatabase(env)) return 'the database is not on this computer';
  return null;
}
