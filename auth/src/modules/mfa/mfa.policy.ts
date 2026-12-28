import { type PlatformScope, readPlatformRoles } from '@crimfig/database/schema';

/** Only platform administrators can set up an authenticator app: they need it to approve withdrawals. Everyone else confirms
 * with an emailed code. People who already use an authenticator can always sign in with it. */
export async function isPlatformAdministrator(db: unknown, userId: string): Promise<boolean> {
  for (const scope of ['auth', 'auth_finance'] as const) if ((await readPlatformRoles(db, userId, scope)).includes('super_admin')) return true;
  return false;
}
/** An administrator of any part of CrimFig. Decides only who is told about a change, never what is allowed. */
export async function isAdministratorAnywhere(db: unknown, userId: string): Promise<boolean> {
  for (const scope of ['auth', 'auth_finance', 'billing', 'ads'] as PlatformScope[]) if ((await readPlatformRoles(db, userId, scope)).includes('super_admin')) return true;
  return false;
}
export const MFA_MAX_FAILURES = 5;
export const MFA_FAILURE_WINDOW_MS = 15 * 60 * 1000;
export const MFA_SETUP_WINDOW_MS = 15 * 60 * 1000;
