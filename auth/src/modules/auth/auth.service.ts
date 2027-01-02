import {
  Injectable, ConflictException, UnauthorizedException, BadRequestException, HttpException, Inject,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { and, eq, ne, sql } from 'drizzle-orm';
import * as argon2 from 'argon2';
import { randomUUID } from 'crypto';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '@crimfig/database/schema';
import { saveEmailNewsChoice } from '../email-news/email-news.store';
import { isAdministratorAnywhere, isStaff, STAFF_CHALLENGE_EXPIRES_IN } from '../mfa/mfa.policy';
import { DATABASE_TOKEN } from '../database/database.module';
import { TokensService, type RotationTiming } from '../tokens/tokens.service';
import { EmailService } from '../email/email.service';
import { CONFIRM_EMAIL_HOURLY_LIMIT } from '../email/confirm-email';
import { config } from '../../config/config';
import { SignupDto } from './dto/signup.dto';
import { LoginDto } from './dto/login.dto';
import { IsNewPassword } from './dto/new-password.decorator';
import { CrimfigLogger } from '@crimfig/shared';
import { IsString, IsNotEmpty } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import {
  AVATAR_ATTRIBUTION,
  SELECTABLE_AVATAR_PRESETS,
  DEFAULT_AVATAR_PRESET_ID,
  getAvatarPreset,
} from './avatar-presets';

// ── DTOs ──────────────────────────────────────────────────────────────────────

export class ForgotPasswordDto {
  @ApiProperty({ example: 'user@example.com' })
  @IsString() @IsNotEmpty()
  email!: string;
}

export class ResendConfirmationDto {
  @ApiProperty({ description: 'The confirmation token from the emailed link. It may have expired.' })
  @IsString() @IsNotEmpty()
  token!: string;
}

export class ResetPasswordDto {
  @ApiProperty({ description: 'Reset token received via email' })
  @IsString() @IsNotEmpty()
  token!: string;

  @ApiProperty({ example: 'NewSecurePassword123!' })
  @IsNewPassword()
  newPassword!: string;
}

// ── Service ───────────────────────────────────────────────────────────────────

@Injectable()
export class AuthService {
  private readonly logger = new CrimfigLogger(AuthService.name, 'auth-api');

  constructor(
    @Inject(DATABASE_TOKEN) private readonly db: NodePgDatabase<typeof schema>,
    private readonly tokensService: TokensService,
    private readonly emailService: EmailService,
    private readonly jwtService: JwtService,
  ) {}

  // ── Signup ────────────────────────────────────────────────────────────────

  async signup(dto: SignupDto) {
    const existing = await this.db.query.users.findFirst({
      where: eq(schema.users.email, dto.email.toLowerCase()),
    });
    if (existing) throw new ConflictException('An account with this email already exists');

    const passwordHash = await argon2.hash(dto.password, { type: argon2.argon2id });

    const [user] = await this.db
      .insert(schema.users)
      .values({
        email: dto.email.toLowerCase(),
        phone: dto.phone,
        passwordHash,
        preferredLocale: dto.preferredLocale ?? config.DEFAULTS.LOCALE,
        status: 'PENDING_VERIFICATION',
      })
      .returning({ id: schema.users.id, email: schema.users.email });

    await this.db.insert(schema.individualProfiles).values({
      userId: user.id,
      country: config.DEFAULTS.COUNTRY,
    });

    // No answer, or an answer we could not save, counts as no. It never stops a sign-up.
    if (typeof dto.emailNews === 'boolean') {
      try { await saveEmailNewsChoice(this.db, user.id, dto.emailNews, 'signup'); }
      catch { this.logger.warn('An email news answer could not be saved at sign-up', { userId: user.id }); }
    }

    // Saved, then sent by the email worker, which tries again if the email provider is down.
    await this.queueConfirmEmail(this.db, user.id);

    this.logger.audit('AUTH_SIGNUP', { userId: user.id });
    return { message: 'Account created. Please check your email to verify your account.', userId: user.id };
  }

  // ── Login ─────────────────────────────────────────────────────────────────

  async login(dto: LoginDto, deviceFingerprint?: string) {
    const user = await this.db.query.users.findFirst({
      where: eq(schema.users.email, dto.email.toLowerCase()),
    });

    if (!user || !user.passwordHash) {
      throw new UnauthorizedException('Invalid credentials');
    }

    const isValid = await argon2.verify(user.passwordHash, dto.password);
    if (!isValid) throw new UnauthorizedException('Invalid credentials');

    if (user.status === 'SUSPENDED') throw new UnauthorizedException('Account suspended. Contact support.');
    if (user.status === 'DELETED') throw new UnauthorizedException('Invalid credentials');

    await this.db
      .update(schema.users)
      .set({ lastLoginAt: new Date(), lastActivityAt: new Date() })
      .where(eq(schema.users.id, user.id));

    // Staff always need a second step: their authenticator, or a code by email (PLAN-0208).
    const staff = await isStaff(this.db, user.id);
    if (user.mfaEnabled || staff) {
      const mfaChallengeToken = await this.tokensService.issueMfaChallengeToken(user.id, staff ? STAFF_CHALLENGE_EXPIRES_IN : undefined);
      const signInMethods = [...(user.mfaEnabled ? ['app'] : []), ...(staff ? ['email'] : [])];
      this.logger.audit('AUTH_LOGIN_MFA_REQUIRED', { userId: user.id });
      return { requiresMfa: true, mfaChallengeToken, signInMethods };
    }

    const tokens = await this.tokensService.issueTokenPair(
      user.id,
      (dto as any).clientId ?? 'crimfig_auth',
      deviceFingerprint,
    );
    this.logger.audit('AUTH_LOGIN_SUCCESS', { userId: user.id });
    return { requiresMfa: false, ...tokens };
  }

  // ── Logout ────────────────────────────────────────────────────────────────

  async logout(userId: string, rawRefreshToken?: string) {
    if (rawRefreshToken) {
      await this.tokensService.revokeRefreshToken(rawRefreshToken, userId);
    }
    this.logger.audit('AUTH_LOGOUT', { userId });
    return { message: 'Logged out successfully' };
  }

  // ── Refresh Token ─────────────────────────────────────────────────────────

  async refreshToken(rawRefreshToken: string, deviceFingerprint?: string, onTiming?: (timing: RotationTiming) => void) {
    const tokens = await this.tokensService.rotateRefreshToken(rawRefreshToken, deviceFingerprint, onTiming);
    return tokens;
  }


  // ── Email Verification ────────────────────────────────────────────────────

  async verifyEmail(token: string) {
    const payload = this.verifyEmailToken(token, 'email_verify');

    const user = await this.db.query.users.findFirst({
      where: eq(schema.users.id, payload.sub),
    });
    if (!user || user.status === 'DELETED' || user.email !== payload.email) throw new BadRequestException('Invalid token');
    if (user.isEmailVerified) return { message: 'Email already verified' };

    const [verified] = await this.db
      .update(schema.users)
      // Confirming an address never lifts a suspension.
      .set({ isEmailVerified: true, status: sql`case when ${schema.users.status} = 'PENDING_VERIFICATION' then 'ACTIVE'::user_status else ${schema.users.status} end` })
      .where(and(eq(schema.users.id, user.id), eq(schema.users.isEmailVerified, false)))
      .returning({ email: schema.users.email, status: schema.users.status });

    if (!verified) return { message: 'Email already verified' };

    this.logger.audit('AUTH_EMAIL_VERIFIED', { userId: user.id });
    if (verified.status === 'ACTIVE') await this.emailService.sendWelcomeEmail({ email: verified.email });
    return { message: 'Email verified successfully.' };
  }

  /** Sends a new link to the account's own address, at most once a minute and five times an hour. */
  async resendVerification(userId: string) {
    const outcome = await this.db.transaction(async tx => {
      const [user] = await tx.select({ status: schema.users.status, confirmed: schema.users.isEmailVerified })
        .from(schema.users).where(eq(schema.users.id, userId)).for('update');
      if (!user || user.status === 'DELETED') return 'missing' as const;
      if (user.confirmed) return 'confirmed' as const;
      const emails = schema.securityEmails;
      const [recent] = await tx.select({
        lastMinute: sql<number>`count(*) filter (where ${emails.createdAt} > now() - interval '1 minute')::int`,
        lastHour: sql<number>`count(*)::int`,
      }).from(emails).where(and(eq(emails.userId, userId), eq(emails.kind, 'confirm_email'), sql`${emails.createdAt} > now() - interval '1 hour'`));
      if (recent.lastMinute > 0) return 'wait' as const;
      if (recent.lastHour >= CONFIRM_EMAIL_HOURLY_LIMIT) return 'limit' as const;
      await this.queueConfirmEmail(tx, userId);
      return 'queued' as const;
    });
    if (outcome === 'missing') throw new BadRequestException('User not found');
    if (outcome === 'confirmed') throw new BadRequestException({ statusCode: 400, code: 'EMAIL_ALREADY_CONFIRMED', message: 'Your email is already confirmed.' });
    if (outcome === 'wait') throw new HttpException({ statusCode: 429, code: 'CONFIRM_EMAIL_WAIT', message: 'We just sent a link. Wait a minute before asking for another.' }, 429);
    if (outcome === 'limit') throw new HttpException({ statusCode: 429, code: 'CONFIRM_EMAIL_LIMIT', message: 'You asked for too many links. Wait an hour, then try again.' }, 429);
    this.logger.audit('AUTH_CONFIRM_EMAIL_REQUESTED', { userId });
    return { message: 'A new confirmation link is on its way.' };
  }

  /** An expired link can still ask for a new one. Only our signed link works here, and only its own address gets the email. */
  async resendFromLink(token: string) {
    const payload = this.verifyEmailToken(token, 'email_verify', true);
    return this.resendVerification(payload.sub);
  }

  private queueConfirmEmail(tx: { insert: (table: any) => any }, userId: string) {
    return schema.queueSecurityEmail(tx, { key: `confirm-email:${randomUUID()}`, kind: 'confirm_email', userId });
  }

  // ── Password Reset ────────────────────────────────────────────────────────

  async forgotPassword(dto: ForgotPasswordDto) {
    const user = await this.db.query.users.findFirst({
      where: eq(schema.users.email, dto.email.toLowerCase()),
    });

    // Always return success — never reveal if email exists
    if (!user || user.status === 'DELETED') return { message: 'If an account with this email exists, a reset link has been sent.' };

    const token = this.issueEmailToken(
      user.id,
      user.email,
      'password_reset',
      config.SECURITY.PASSWORD_RESET_EXPIRES_IN,
    );
    await this.emailService.sendPasswordResetEmail({ email: user.email }, token);

    this.logger.audit('AUTH_PASSWORD_RESET_REQUESTED', { userId: user.id });
    return { message: 'If an account with this email exists, a reset link has been sent.' };
  }

  async resetPassword(dto: ResetPasswordDto) {
    const payload = this.verifyEmailToken(dto.token, 'password_reset');

    const newHash = await argon2.hash(dto.newPassword, { type: argon2.argon2id });
    await this.db.transaction(async tx => {
      const changed = await tx.update(schema.users).set({ passwordHash: newHash }).where(and(eq(schema.users.id, payload.sub), ne(schema.users.status, 'DELETED'))).returning({ id: schema.users.id });
      if (!changed.length) throw new BadRequestException('Invalid or expired token. Please request a new one.');
      // Revoke all existing sessions after password reset
      await tx.update(schema.refreshTokens).set({ revokedAt: new Date() }).where(eq(schema.refreshTokens.userId, payload.sub));
      const changedAt = Date.now();
      await schema.queueSecurityEmail(tx, { key: `password-changed:${payload.sub}:${changedAt}`, kind: 'password_changed', userId: payload.sub });
      if (await isAdministratorAnywhere(tx, payload.sub)) await schema.queueSecurityEmail(tx, { key: `admin-password-changed:${payload.sub}:${changedAt}`, kind: 'admin_password_changed', userId: null });
    });

    this.logger.audit('AUTH_PASSWORD_RESET_SUCCESS', { userId: payload.sub });
    return { message: 'Password reset successfully. Please log in with your new password.' };
  }

  // ── Profile avatar ───────────────────────────────────────────────────────────

  avatarCatalog() {
    return {
      defaultId: DEFAULT_AVATAR_PRESET_ID,
      presets: SELECTABLE_AVATAR_PRESETS,
      attribution: AVATAR_ATTRIBUTION,
    };
  }

  async getProfile(userId: string) {
    const [user] = await this.db
      .select({
        id: schema.users.id,
        email: schema.users.email,
        preferredLocale: schema.users.preferredLocale,
        avatarPresetId: schema.users.avatarPresetId,
        avatarVersion: schema.users.avatarVersion,
        timeZone: schema.individualProfiles.timezone,
        emailVerified: schema.users.isEmailVerified,
      })
      .from(schema.users)
      .leftJoin(schema.individualProfiles, eq(schema.individualProfiles.userId, schema.users.id))
      .where(eq(schema.users.id, userId))
      .limit(1);
    if (!user) throw new UnauthorizedException('Account is not available');

    const stored = getAvatarPreset(user.avatarPresetId);
    const preset = stored || getAvatarPreset(DEFAULT_AVATAR_PRESET_ID)!;
    return {
      userId: user.id,
      email: user.email,
      emailVerified: user.emailVerified,
      preferredLocale: user.preferredLocale,
      timeZone: user.timeZone ?? null,
      avatar: {
        kind: stored ? 'preset' : 'default',
        presetId: preset.id,
        label: preset.label,
        alt: preset.alt,
        url: `${config.APP.AUTH_WEB_URL}/avatars/chibi/${preset.file}?v=${user.avatarVersion}`,
        version: user.avatarVersion,
      },
    };
  }

  async updatePreferredLocale(userId:string,preferredLocale:string) {
    const {isSupportedLocale}=await import('../../../../shared/src/config/supported-locales');
    if(!isSupportedLocale(preferredLocale))throw new BadRequestException('Choose a supported language.');
    const [updated]=await this.db.update(schema.users).set({preferredLocale,updatedAt:new Date()})
      .where(eq(schema.users.id,userId)).returning({id:schema.users.id});
    if(!updated)throw new UnauthorizedException('Account is not available');
    return {preferredLocale};
  }

  async updateTimeZone(userId: string, timeZone: string | null) {
    const [user] = await this.db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.id, userId)).limit(1);
    if (!user) throw new UnauthorizedException('Account is not available');
    await this.db.insert(schema.individualProfiles).values({ userId, timezone: timeZone, country: null })
      .onConflictDoUpdate({ target: schema.individualProfiles.userId, set: { timezone: timeZone, updatedAt: new Date() } });
    return { timeZone };
  }

  async updateAvatarPreset(userId: string, presetId: string | null) {
    const preset = presetId === null ? undefined : SELECTABLE_AVATAR_PRESETS.find(candidate => candidate.id === presetId);
    if (presetId !== null && !preset) throw new BadRequestException('Choose a valid avatar preset.');
    const [updated] = await this.db
      .update(schema.users)
      .set({
        avatarPresetId: preset ? preset.id : null,
        avatarVersion: sql`${schema.users.avatarVersion} + 1`,
        avatarUpdatedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(schema.users.id, userId))
      .returning({ id: schema.users.id });
    if (!updated) throw new UnauthorizedException('Account is not available');
    return this.getProfile(userId);
  }

  // ── Internal: Email-purpose JWTs ─────────────────────────────────────────

  private issueEmailToken(
    userId: string,
    email: string,
    purpose: 'password_reset',
    expiresIn: string,
  ): string {
    return this.jwtService.sign(
      { sub: userId, email, purpose },
      { secret: config.JWT.ACCESS_SECRET, expiresIn },
    );
  }

  private verifyEmailToken(token: string, expectedPurpose: string, ignoreExpiration = false): { sub: string; email: string } {
    try {
      const payload = this.jwtService.verify<{ sub: string; email: string; purpose: string }>(
        token,
        { secret: config.JWT.ACCESS_SECRET, ignoreExpiration },
      );
      if (payload.purpose !== expectedPurpose) throw new Error('Wrong token purpose');
      return payload;
    } catch {
      throw new BadRequestException('Invalid or expired token. Please request a new one.');
    }
  }
}
