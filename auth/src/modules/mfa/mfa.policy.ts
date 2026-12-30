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
/** Anyone with a current role in any part of CrimFig. Decides who gets a code by email at sign-in. */
export async function isStaff(db: unknown, userId: string): Promise<boolean> {
  for (const scope of ['auth', 'auth_finance', 'billing', 'ads'] as PlatformScope[]) if ((await readPlatformRoles(db, userId, scope)).length) return true;
  return false;
}
/** Long enough for an email to arrive. */
export const STAFF_CHALLENGE_EXPIRES_IN = '15m';
export const EMAIL_CODE_LIFETIME_MS = 10 * 60 * 1000;
export const EMAIL_CODE_RESEND_MS = 60 * 1000;
export const EMAIL_CODE_MAX_SENDS = 5;
export const EMAIL_CODE_SEND_WINDOW_MS = 15 * 60 * 1000;
export const MFA_MAX_FAILURES = 5;
export const MFA_FAILURE_WINDOW_MS = 15 * 60 * 1000;
export const MFA_SETUP_WINDOW_MS = 15 * 60 * 1000;
