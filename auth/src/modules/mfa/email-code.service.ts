import { createHmac, randomInt, randomUUID, timingSafeEqual } from 'crypto';
import { ForbiddenException, HttpException, Inject, Injectable, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { and, eq, gt, gte, isNull, lt } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '@crimfig/database/schema';
import { CrimfigLogger } from '@crimfig/shared';
import { config } from '../../config/config';
import { DATABASE_TOKEN } from '../database/database.module';
import { EmailService } from '../email/email.service';
import { type JwtPayload, TokensService } from '../tokens/tokens.service';
import { EMAIL_CODE_LIFETIME_MS, EMAIL_CODE_MAX_SENDS, EMAIL_CODE_RESEND_MS, EMAIL_CODE_SEND_WINDOW_MS, isStaff } from './mfa.policy';
import { MfaService } from './mfa.service';

type Blocked = { blocked: 'staff' | 'used' | 'wait' | 'limit' };
const refused = (status: number, code: string, message: string) => new HttpException({ statusCode: status, code, message }, status);

/**
 * PLAN-0208. An emailed code is a second way for staff to finish signing in, and nothing else.
 * It never confirms a money, role or security action: those ask for a fresh authenticator code of their own.
 */
@Injectable()
export class EmailCodeService {
  private readonly logger = new CrimfigLogger(EmailCodeService.name, 'auth-api');
  constructor(
    @Inject(DATABASE_TOKEN) private readonly db: NodePgDatabase<typeof schema>,
    private readonly mfa: MfaService,
    private readonly email: EmailService,
    private readonly tokens: TokensService,
  ) {}

  /** Keyed and bound to one code of one sign-in attempt, so a database copy alone cannot reveal or reuse it. */
  private hash(row: { id: string; userId: string; challengeId: string }, code: string) {
    const key = createHmac('sha256', Buffer.from(config.ENCRYPTION.KEY, 'hex')).update('sign-in-email-code-v1').digest();
    return createHmac('sha256', key).update(`${row.id}:${row.userId}:${row.challengeId}:${code}`).digest('hex');
  }
  /** Sign-in attempts started before this release have no ID, so they cannot use an emailed code. */
  private challengeId(challenge: JwtPayload): string {
    if (!challenge.jti) throw new UnauthorizedException('Sign in again');
    return challenge.jti;
  }
  private refuse({ blocked }: Blocked): never {
    if (blocked === 'staff') throw new ForbiddenException({ statusCode: 403, code: 'EMAIL_CODE_UNAVAILABLE', message: 'This account cannot sign in with an emailed code' });
    if (blocked === 'used') throw new UnauthorizedException('Sign in again');
    throw blocked === 'wait' ? refused(429, 'EMAIL_CODE_WAIT', 'Wait a minute before asking for another code.')
      : refused(429, 'EMAIL_CODE_LIMIT', 'You asked for too many codes. Wait 15 minutes, then try again.');
  }

  async send(challenge: JwtPayload): Promise<{ sentTo: string; resendInSeconds: number }> {
    const userId = challenge.sub, challengeId = this.challengeId(challenge), table = schema.signInEmailCodes;
    const id = randomUUID(), code = String(randomInt(1_000_000)).padStart(6, '0');
    // Too many wrong codes also stops new ones being sent, so a new code never gives more guesses.
    const result = await this.mfa.attempt<Blocked | { address: string; now: number; expiresAt: number }>(userId, async (tx, now) => {
      const user = await this.mfa.activeUser(tx, userId);
      if (!user) return { failure: 'account' };
      if (!await isStaff(tx, userId)) return { blocked: 'staff' };
      const recent = await tx.select().from(table).where(and(eq(table.userId, userId), gte(table.createdAt, new Date(now - EMAIL_CODE_SEND_WINDOW_MS))));
      const own = recent.filter((row: any) => row.challengeId === challengeId);
      if (own.some((row: any) => row.consumedAt)) return { blocked: 'used' };
      if (own.some((row: any) => now - row.createdAt.getTime() < EMAIL_CODE_RESEND_MS)) return { blocked: 'wait' };
      if (recent.length >= EMAIL_CODE_MAX_SENDS) return { blocked: 'limit' };
      const expiresAt = Math.min(now + EMAIL_CODE_LIFETIME_MS, (challenge.exp ?? 0) * 1000);
      if (expiresAt <= now) return { blocked: 'used' };
      await tx.delete(table).where(and(eq(table.userId, userId), lt(table.createdAt, new Date(now - 24 * 60 * 60 * 1000))));
      // Only the newest code of an attempt works.
      await tx.update(table).set({ supersededAt: new Date(now) }).where(and(eq(table.challengeId, challengeId), isNull(table.supersededAt), isNull(table.consumedAt)));
      await tx.insert(table).values({ id, userId, challengeId, codeHash: this.hash({ id, userId, challengeId }, code), createdAt: new Date(now), expiresAt: new Date(expiresAt) });
      return { address: user.email, now, expiresAt };
    });
    if ('blocked' in result) this.refuse(result);
    const minutes = Math.max(1, Math.floor((result.expiresAt - result.now) / 60_000));
    if (!await this.email.sendSignInCode({ email: result.address }, { code, minutes })) {
      await this.db.update(table).set({ supersededAt: new Date() }).where(and(eq(table.id, id), isNull(table.supersededAt)));
      this.logger.warn('AUTH_LOGIN_EMAIL_CODE_NOT_SENT', { userId });
      throw new ServiceUnavailableException({ statusCode: 503, code: 'EMAIL_CODE_NOT_SENT', message: 'We could not send your code. Wait a minute, then try again.' });
    }
    this.logger.audit('AUTH_LOGIN_EMAIL_CODE_SENT', { userId });
    return { sentTo: result.address.replace(/^(.)[^@]*/, '$1•••'), resendInSeconds: EMAIL_CODE_RESEND_MS / 1000 };
  }

  async verify(challenge: JwtPayload, code: string, clientId = 'crimfig_auth', deviceFingerprint?: string) {
    const userId = challenge.sub, challengeId = this.challengeId(challenge), table = schema.signInEmailCodes;
    const result = await this.mfa.attempt<Blocked | { accepted: true }>(userId, async (tx, now) => {
      if (!await this.mfa.activeUser(tx, userId)) return { failure: 'account' };
      if (!await isStaff(tx, userId)) return { blocked: 'staff' };
      const [row] = await tx.select().from(table).where(and(eq(table.userId, userId), eq(table.challengeId, challengeId),
        isNull(table.supersededAt), isNull(table.consumedAt), gt(table.expiresAt, new Date(now)))).for('update');
      if (!row || !/^\d{6}$/.test(code) || !timingSafeEqual(Buffer.from(row.codeHash, 'hex'), Buffer.from(this.hash(row, code), 'hex'))) return { failure: 'code' };
      await tx.update(table).set({ consumedAt: new Date(now) }).where(eq(table.id, row.id));
      return { accepted: true };
    });
    if ('blocked' in result) this.refuse(result);
    const tokens = await this.tokens.issueTokenPair(userId, clientId, deviceFingerprint);
    this.logger.audit('AUTH_LOGIN_MFA_SUCCESS', { userId, method: 'EMAIL_CODE' });
    return tokens;
  }
}
