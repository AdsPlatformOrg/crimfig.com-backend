import {
  Injectable, Inject, BadRequestException, UnauthorizedException, ConflictException, ForbiddenException, HttpException,
} from '@nestjs/common';
import { eq, and, gte, isNull, lt, sql } from 'drizzle-orm';
import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'crypto';
import * as argon2 from 'argon2';
import * as QRCode from 'qrcode';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '@crimfig/database/schema';
import { DATABASE_TOKEN } from '../database/database.module';
import { config } from '../../config/config';
import { CrimfigLogger, FINANCIAL_SECURITY_POLICY } from '@crimfig/shared';

import { TokensService } from '../tokens/tokens.service';
import { MFA_FAILURE_WINDOW_MS, MFA_MAX_FAILURES, MFA_SETUP_WINDOW_MS, isAdministratorAnywhere, isPlatformAdministrator } from './mfa.policy';

const { generateSecret, generateURI, verifySync } = require('otplib');

// ─────────────────────────────────────────────────────────────────────────────
// MfaService — TOTP (RFC 6238) Two-Factor Authentication
//
// MFA secrets are encrypted with AES-256-GCM before storage in the database.
// Backup codes are single-use and stored encrypted (not hashed) so they
// can be individually revoked on first use.
// ─────────────────────────────────────────────────────────────────────────────

const BACKUP_CODE_COUNT = 8;
const BACKUP_CODE_LENGTH = 8;
const TOTP_STEP_MS = 30_000;
type Failure = { failure: 'limited' | 'password' | 'code' | 'account' };

function validTotp(code: string, secret: string, now = Date.now()): boolean {
  if (!/^\d{6}$/.test(code)) return false;
  try { return verifySync({ token: code, secret, epoch: Math.floor(now / 1000), epochTolerance: 0, period: 30, digits: 6 }).valid === true; }
  catch { return false; }
}

@Injectable()
export class MfaService {
  private readonly logger = new CrimfigLogger(MfaService.name, 'auth-api');
  private readonly encKey: Buffer;

  constructor(
    @Inject(DATABASE_TOKEN) private readonly db: NodePgDatabase<typeof schema>,
    private readonly tokensService: TokensService,
  ) {
    this.encKey = Buffer.from(config.ENCRYPTION.KEY, 'hex');
    if (this.encKey.length !== 32) {
      throw new Error('[MfaService] ENCRYPTION_KEY must be exactly 32 bytes (64 hex chars)');
    }
  }

  // ── Encryption helpers (AES-256-GCM) ─────────────────────────────────────

  private encryptSecret(plaintext: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.encKey, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, tag, encrypted]).toString('base64');
  }

  private decryptSecret(stored: string): string {
    const buf = Buffer.from(stored, 'base64');
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const ciphertext = buf.subarray(28);
    const decipher = createDecipheriv('aes-256-gcm', this.encKey, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  }

  // ── Backup codes ──────────────────────────────────────────────────────────

  private generateBackupCodes(): string[] {
    return Array.from({ length: BACKUP_CODE_COUNT }, () =>
      randomBytes(Math.ceil(BACKUP_CODE_LENGTH / 2))
        .toString('hex')
        .slice(0, BACKUP_CODE_LENGTH)
        .toUpperCase(),
    );
  }

  // ── Shared checks ─────────────────────────────────────────────────────────

  /**
   * Runs one attempt at a time per account. Work returns a failure instead of throwing, so the failed attempt is
   * saved with the transaction and still counts towards the limit.
   */
  async attempt<T extends object>(userId: string, work: (tx: any, now: number) => Promise<T | Failure>): Promise<T> {
    const result = await this.db.transaction(async tx => {
      await tx.execute(sql`set local lock_timeout = '3s'`);
      await tx.execute(sql`set local statement_timeout = '8s'`);
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`mfa:${userId}`},0))`);
      const now = Date.now();
      const [recent] = await tx.select({ count: sql<number>`count(*)::integer` }).from(schema.mfaAttempts)
        .where(and(eq(schema.mfaAttempts.userId, userId), gte(schema.mfaAttempts.failedAt, new Date(now - MFA_FAILURE_WINDOW_MS))));
      if (!recent || recent.count >= MFA_MAX_FAILURES) return { failure: 'limited' } as Failure;
      const outcome = await work(tx, now);
      if ('failure' in outcome && outcome.failure !== 'account') {
        await tx.insert(schema.mfaAttempts).values({ userId, failedAt: new Date(now) });
        await tx.delete(schema.mfaAttempts).where(and(eq(schema.mfaAttempts.userId, userId), lt(schema.mfaAttempts.failedAt, new Date(now - MFA_FAILURE_WINDOW_MS))));
      }
      return outcome;
    });
    if (!('failure' in result)) return result as T;
    this.logger.warn('MFA_ATTEMPT_REJECTED', { userId, reason: result.failure });
    if (result.failure === 'limited') throw new HttpException('Too many attempts. Wait 15 minutes, then try again.', 429);
    if (result.failure === 'account') throw new UnauthorizedException('Account is not available');
    // Not 401: the browser session is still valid, and 401 would drop it.
    throw new ForbiddenException({ statusCode: 403, code: result.failure === 'password' ? 'PASSWORD_REJECTED' : 'CODE_REJECTED',
      message: result.failure === 'password' ? 'Password was not accepted' : 'That code was not accepted' });
  }
  /** Runs the work in the same transaction as the password check. Wrong passwords count towards the shared limit. */
  async confirmPassword<T extends object>(userId: string, password: string, work: (tx: any) => Promise<T>): Promise<T> {
    return (await this.attempt<{ saved: T }>(userId, async tx => {
      const user = await this.activeUser(tx, userId);
      if (!user) return { failure: 'account' };
      if (!await this.passwordMatches(user, password)) return { failure: 'password' };
      return { saved: await work(tx) };
    })).saved;
  }
  async activeUser(tx: any, userId: string) {
    const [user] = await tx.select().from(schema.users).where(eq(schema.users.id, userId)).for('update');
    return user && user.status !== 'SUSPENDED' && user.status !== 'DELETED' ? user : null;
  }
  private async passwordMatches(user: { passwordHash: string | null }, password: string) {
    if (!user.passwordHash || typeof password !== 'string' || !password || password.length > 128) return false;
    try { return await argon2.verify(user.passwordHash, password); } catch { return false; }
  }
  /** Accepts the current code or the one just before it, and uses each code once per device. */
  private async consumeTotp(tx: any, device: { id: string; secretOrPublicKey: string }, code: string, now: number): Promise<boolean> {
    const secret = this.decryptSecret(device.secretOrPublicKey);
    const at = [now, now - TOTP_STEP_MS].find(time => validTotp(code, secret, time));
    if (at === undefined) return false;
    const used = await tx.insert(schema.financialTotpUses).values({ deviceId: device.id, step: Math.floor(at / TOTP_STEP_MS) })
      .onConflictDoNothing().returning({ deviceId: schema.financialTotpUses.deviceId });
    return used.length === 1;
  }
  private devices(tx: any, userId: string, type: 'TOTP' | 'BACKUP_CODE') {
    return tx.select().from(schema.mfaDevices).where(and(eq(schema.mfaDevices.userId, userId), eq(schema.mfaDevices.type, type),
      eq(schema.mfaDevices.isVerified, true), isNull(schema.mfaDevices.revokedAt))).for('update');
  }
  /** Sign-in and turning off accept a backup code. Approving money never does. */
  private async consumeSignInCode(tx: any, userId: string, code: string, now: number): Promise<'TOTP' | 'BACKUP_CODE' | null> {
    if (/^\d{6}$/.test(code)) {
      for (const device of await this.devices(tx, userId, 'TOTP')) {
        if (!await this.consumeTotp(tx, device, code, now)) continue;
        await tx.update(schema.mfaDevices).set({ lastUsedAt: new Date(now) }).where(eq(schema.mfaDevices.id, device.id));
        return 'TOTP';
      }
      return null;
    }
    if (!/^[A-F0-9]{8}$/i.test(code)) return null;
    for (const device of await this.devices(tx, userId, 'BACKUP_CODE')) {
      if (!timingSafeEqual(Buffer.from(this.decryptSecret(device.secretOrPublicKey).toUpperCase()), Buffer.from(code.toUpperCase()))) continue;
      await tx.update(schema.mfaDevices).set({ revokedAt: new Date(now) }).where(eq(schema.mfaDevices.id, device.id));
      return 'BACKUP_CODE';
    }
    return null;
  }
  private async requireEnrollment(userId: string) {
    if (!await isAdministratorAnywhere(this.db, userId)) throw new ForbiddenException('Only platform administrators can set up an authenticator app.');
  }
  /** Saved with the change. An administrator's change also goes to the security addresses. */
  private async announce(tx: any, userId: string, change: 'on' | 'off' | 'reset', now: number) {
    await schema.queueSecurityEmail(tx, { key: `two-step-${change}:${userId}:${now}`, kind: `two_step_${change}`, userId });
    if (await isAdministratorAnywhere(tx, userId)) await schema.queueSecurityEmail(tx, { key: `admin-two-step-${change}:${userId}:${now}`, kind: `admin_two_step_${change}`, userId: null });
  }

  // ── Setup ─────────────────────────────────────────────────────────────────

  async initiateTotpEnrollment(userId: string, userEmail: string, password: string): Promise<{ secret: string; qrCodeDataUrl: string; otpauthUrl: string }> {
    await this.requireEnrollment(userId);
    const secret = generateSecret();
    const otpauthUrl = generateURI({ issuer: 'CrimFig', label: userEmail, secret });
    const result = await this.attempt(userId, async (tx, now) => {
      const user = await this.activeUser(tx, userId);
      if (!user) return { failure: 'account' };
      if (!await this.passwordMatches(user, password)) return { failure: 'password' };
      if (user.mfaEnabled || (await this.devices(tx, userId, 'TOTP')).length) return { exists: true };
      // Starting again replaces an unfinished setup.
      await tx.update(schema.mfaDevices).set({ revokedAt: new Date(now) }).where(and(eq(schema.mfaDevices.userId, userId),
        eq(schema.mfaDevices.isVerified, false), isNull(schema.mfaDevices.revokedAt)));
      await tx.insert(schema.mfaDevices).values({ userId, type: 'TOTP', secretOrPublicKey: this.encryptSecret(secret),
        nickname: 'Authenticator App', isVerified: false, isPrimary: false, createdAt: new Date(now) });
      return { exists: false };
    });
    if (result.exists) throw new ConflictException('Two-step sign-in is already on for this account');
    return { secret, qrCodeDataUrl: await QRCode.toDataURL(otpauthUrl), otpauthUrl };
  }

  /** Backup codes are returned once, on this response only. */
  async confirmTotpEnrollment(userId: string, code: string): Promise<{ backupCodes: string[] }> {
    await this.requireEnrollment(userId);
    const plainCodes = this.generateBackupCodes();
    const result = await this.attempt(userId, async (tx, now) => {
      if (!await this.activeUser(tx, userId)) return { failure: 'account' };
      const [device] = await tx.select().from(schema.mfaDevices).where(and(eq(schema.mfaDevices.userId, userId), eq(schema.mfaDevices.type, 'TOTP'),
        eq(schema.mfaDevices.isVerified, false), isNull(schema.mfaDevices.revokedAt), gte(schema.mfaDevices.createdAt, new Date(now - MFA_SETUP_WINDOW_MS)))).for('update');
      if (!device) return { missing: true };
      if (!await this.consumeTotp(tx, device, code, now)) return { failure: 'code' };
      await tx.update(schema.mfaDevices).set({ isVerified: true, isPrimary: true, lastUsedAt: new Date(now), confirmedAt: new Date(now) })
        .where(eq(schema.mfaDevices.id, device.id));
      await tx.insert(schema.mfaDevices).values(plainCodes.map(value => ({ userId, type: 'BACKUP_CODE' as const,
        secretOrPublicKey: this.encryptSecret(value), nickname: 'Backup Code', isVerified: true, isPrimary: false })));
      await tx.update(schema.users).set({ mfaEnabled: true }).where(eq(schema.users.id, userId));
      await this.announce(tx, userId, 'on', now);
      return { missing: false };
    });
    if (result.missing) throw new BadRequestException('Setup expired. Start again.');
    this.logger.audit('MFA_TOTP_ENROLLED', { userId });
    return { backupCodes: plainCodes };
  }

  // ── Approving money ───────────────────────────────────────────────────────

  /** Financial authorization uses a fresh TOTP only and consumes its device/time step in the caller's transaction. */
  async consumeFinancialTotp(tx: any, userId: string, code: string, now: number, waitMs: number = FINANCIAL_SECURITY_POLICY.recoveryCooldownMs): Promise<boolean> {
    if (!/^\d{6}$/.test(code) || !Number.isSafeInteger(now) || now <= 0) return false;
    const devices = await tx.select().from(schema.mfaDevices).where(and(
      eq(schema.mfaDevices.userId, userId), eq(schema.mfaDevices.type, 'TOTP'),
      eq(schema.mfaDevices.isVerified, true), isNull(schema.mfaDevices.revokedAt),
    )).for('update');
    const step = Math.floor(now / 30_000);
    for (const device of devices) {
      // An MFA reset/new device cannot immediately authorize a money movement.
      const enrolledAt = device.confirmedAt ? new Date(device.confirmedAt).getTime() : NaN;
      if (!Number.isFinite(enrolledAt) || now - enrolledAt < waitMs) continue;
      if (!validTotp(code, this.decryptSecret(device.secretOrPublicKey), now)) continue;
      const inserted = await tx.insert(schema.financialTotpUses).values({ deviceId: device.id, step })
        .onConflictDoNothing().returning({ deviceId: schema.financialTotpUses.deviceId });
      if (inserted.length !== 1) return false;
      await tx.update(schema.mfaDevices).set({ lastUsedAt: new Date(now) }).where(eq(schema.mfaDevices.id, device.id));
      return true;
    }
    return false;
  }


  /**
   * PLAN-0191. Checks a fresh authenticator code for one money action and saves the result in the same transaction.
   * Wrong codes count towards the shared limit. Backup codes are never accepted.
   */
  confirmMoneyAction<T extends object>(userId: string, code: string, save: (tx: any) => Promise<T>): Promise<T> {
    return this.confirmAdminAction(userId, code, FINANCIAL_SECURITY_POLICY.adminAuthenticatorWaitMs, save, isAdministratorAnywhere);
  }
  /** The same check with the wait the action needs. Anything that decides who can approve withdrawals uses recoveryCooldownMs. */
  async confirmAdminAction<T extends object>(userId: string, code: string, waitMs: number, save: (tx: any) => Promise<T>, allowed: (db: unknown, userId: string) => Promise<boolean> = isPlatformAdministrator): Promise<T> {
    const result = await this.attempt<{ saved: T } | { blocked: 'missing' | 'waiting' | 'role' }>(userId, async (tx, now) => {
      const user = await this.activeUser(tx, userId);
      if (user?.status !== 'ACTIVE') return { failure: 'account' };
      // Not 401: the browser session is still valid, and 401 would drop it.
      if (!await allowed(tx, userId)) return { blocked: 'role' };
      const devices = await this.devices(tx, userId, 'TOTP');
      if (!devices.length) return { blocked: 'missing' };
      if (!devices.some((device: any) => device.confirmedAt
        && now - new Date(device.confirmedAt).getTime() >= waitMs)) return { blocked: 'waiting' };
      if (!await this.consumeFinancialTotp(tx, userId, code, now, waitMs)) return { failure: 'code' };
      return { saved: await save(tx) };
    });
    if ('saved' in result) return result.saved;
    if (result.blocked === 'role') throw new ForbiddenException('Only a Platform Admin can confirm this action.');
    throw new ForbiddenException(result.blocked === 'missing'
      ? { statusCode: 403, code: 'AUTHENTICATOR_REQUIRED', message: 'Set up an authenticator app before you use this action.' }
      : { statusCode: 403, code: 'AUTHENTICATOR_WAITING', message: `A new authenticator app can confirm this ${waitMs < 3_600_000 ? `${waitMs / 60_000} minutes` : `${waitMs / 3_600_000} hours`} after setup.` });
  }

  // ── Turning off and resetting ─────────────────────────────────────────────

  private async revokeAll(tx: any, userId: string, now: number) {
    await tx.update(schema.mfaDevices).set({ revokedAt: new Date(now) }).where(and(eq(schema.mfaDevices.userId, userId), isNull(schema.mfaDevices.revokedAt)));
    await tx.update(schema.users).set({ mfaEnabled: false }).where(eq(schema.users.id, userId));
  }

  async disableMfa(userId: string, password: string, code: string): Promise<{ message: string }> {
    await this.attempt(userId, async (tx, now) => {
      const user = await this.activeUser(tx, userId);
      if (!user) return { failure: 'account' };
      if (!await this.passwordMatches(user, password)) return { failure: 'password' };
      if (!await this.consumeSignInCode(tx, userId, code, now)) return { failure: 'code' };
      await this.revokeAll(tx, userId, now);
      await this.announce(tx, userId, 'off', now);
      return { done: true };
    });
    this.logger.audit('MFA_DISABLED', { userId });
    return { message: 'Two-step sign-in is off' };
  }

  /** Called only after the password was accepted. The answer is the same whether or not a request was already open. */
  async requestReset(userId: string): Promise<{ message: string }> {
    await this.attempt(userId, async (tx, now) => {
      const user = await this.activeUser(tx, userId);
      if (!user?.mfaEnabled) return { failure: 'account' };
      const [open] = await tx.select().from(schema.mfaResets).where(and(eq(schema.mfaResets.userId, userId), eq(schema.mfaResets.state, 'pending'))).for('update');
      const expiresAt = new Date(now + 7 * 24 * 60 * 60 * 1000);
      if (!open) await tx.insert(schema.mfaResets).values({ userId, expiresAt });
      else if (new Date(open.expiresAt).getTime() <= now) await tx.update(schema.mfaResets).set({ requestedAt: new Date(now), expiresAt }).where(eq(schema.mfaResets.id, open.id));
      return { done: true };
    });
    this.logger.audit('MFA_RESET_REQUESTED', { userId });
    return { message: 'Your request was sent. An administrator will check it is you before resetting two-step sign-in.' };
  }

  /** The caller has already locked the request and checked the deciding administrator inside this transaction. */
  async applyReset(tx: any, userId: string, now: number): Promise<void> {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`mfa:${userId}`},0))`);
    await this.revokeAll(tx, userId, now);
    await this.announce(tx, userId, 'reset', now);
    await tx.delete(schema.mfaAttempts).where(eq(schema.mfaAttempts.userId, userId));
    await tx.update(schema.refreshTokens).set({ revokedAt: new Date(now) }).where(and(eq(schema.refreshTokens.userId, userId), isNull(schema.refreshTokens.revokedAt)));
  }

  // ── Status ─────────────────────────────────────────────────────────────────

  async getMfaStatus(userId: string) {
    const activeDevice = await this.db.query.mfaDevices.findFirst({
      where: and(
        eq(schema.mfaDevices.userId, userId),
        eq(schema.mfaDevices.type, 'TOTP'),
        eq(schema.mfaDevices.isVerified, true),
        isNull(schema.mfaDevices.revokedAt),
      ),
    });

    const backupDevices = await this.db.query.mfaDevices.findMany({
      where: and(
        eq(schema.mfaDevices.userId, userId),
        eq(schema.mfaDevices.type, 'BACKUP_CODE'),
        eq(schema.mfaDevices.isVerified, true),
        isNull(schema.mfaDevices.revokedAt),
      ),
    });

    return {
      mfaEnabled: !!activeDevice,
      totpConfigured: !!activeDevice,
      backupCodesRemaining: backupDevices.length,
      enrollmentAvailable: !activeDevice && await isAdministratorAnywhere(this.db, userId),
      // A new authenticator can approve money only after this time.
      approvalsFrom: activeDevice?.confirmedAt
        ? new Date(new Date(activeDevice.confirmedAt).getTime() + FINANCIAL_SECURITY_POLICY.recoveryCooldownMs).toISOString() : null,
      adminActionsFrom: activeDevice?.confirmedAt
        ? new Date(new Date(activeDevice.confirmedAt).getTime() + FINANCIAL_SECURITY_POLICY.adminAuthenticatorWaitMs).toISOString() : null,
    };
  }

  // ── Login Challenge Verification ─────────────────────────────────────────

  async verifyLoginChallenge(
    userId: string,
    code: string,
    clientId: string = 'crimfig_auth',
    deviceFingerprint?: string,
  ) {
    const { method } = await this.attempt(userId, async (tx, now) => {
      const user = await this.activeUser(tx, userId);
      if (!user?.mfaEnabled) return { failure: 'account' };
      const accepted = await this.consumeSignInCode(tx, userId, code, now);
      return accepted ? { method: accepted } : { failure: 'code' };
    });

    const tokens = await this.tokensService.issueTokenPair(userId, clientId, deviceFingerprint);
    this.logger.audit('AUTH_LOGIN_MFA_SUCCESS', { userId, method });
    return tokens;
  }
}

