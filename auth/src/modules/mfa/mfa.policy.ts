import { type PlatformScope, readPlatformRoles } from '@crimfig/database/schema';

/** Someone who can manage admin access or approve withdrawals. Decides who may confirm computers. Never widen this to every Platform Admin. */
export async function isPlatformAdministrator(db: unknown, userId: string): Promise<boolean> {
  for (const scope of ['auth', 'auth_finance'] as const) if ((await readPlatformRoles(db, userId, scope)).includes('super_admin')) return true;
  return false;
}
/** A Platform Admin of any part of CrimFig. Only they can set up an authenticator app and confirm money actions with it, and the service
 * that does the action checks its own role too. Everyone else confirms with an emailed code. An authenticator already set up always works at sign-in. */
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
