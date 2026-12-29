import { createHmac, randomInt, timingSafeEqual } from 'crypto';
import { ConflictException, HttpException, Inject, Injectable, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { and, desc, eq, gte, isNull, sql } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '@crimfig/database/schema';
import { ChallengeProposal, challengeLifetime, FinancialChallenge, FinancialProofIssuer,
  proposalDigest, proposalMessage, verifyChallengeProposal, financialKeyId, signPrivateRequest, readPrivateResponse } from '@crimfig/shared';
import { DATABASE_TOKEN } from '../database/database.module';
import { EmailService } from '../email/email.service';
import { MfaService } from '../mfa/mfa.service';
import { config } from '../../config/config';

const RESEND_WAIT_MS = 60_000, MAX_CODES = 3, MAX_ATTEMPTS = 5;
const tooMany = (message: string) => new HttpException(message, 429);
const maskEmail = (email: string) => email.replace(/^(.)[^@]*/, '$1•••');

@Injectable()
export class FinancialAuthorizationService {
  constructor(@Inject(DATABASE_TOKEN) private readonly db: NodePgDatabase<typeof schema>, private readonly mfa: MfaService, private readonly email: EmailService) {}
  private async authority(path: string, body: object): Promise<any> {
    let origin: string;
    try {
      const url = new URL(config.FINANCIAL_AUTH.AUTHORITY_URL || '');
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error();
      origin = url.origin;
    } catch { throw new ServiceUnavailableException('Independent financial authority is unavailable'); }
    const { privateKey, keyId } = this.signer();
    const request = signPrivateRequest(path, body, keyId, privateKey);
    const response = await fetch(`${origin}${path}`, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request) });
    if (!response.ok) throw new ServiceUnavailableException('Withdrawal challenge could not be retrieved');
    const text = await response.text();
    if (Buffer.byteLength(text) > 65536) throw new ServiceUnavailableException('Invalid challenge response');
    return readPrivateResponse(JSON.parse(text), request, this.keys());
  }
  async begin(actorId: string, reference: string) {
    if (!/^wd_[a-f0-9]{40}$/.test(reference)) throw new ForbiddenException('Invalid withdrawal reference');
    const proposal = await this.authority('/internal/v1/withdrawals/challenge', { userId: actorId, reference }) as ChallengeProposal;
    if (proposal.purpose !== 'owner_authorization' || proposal.items?.[0]?.reference !== reference) throw new ForbiddenException('Withdrawal challenge reference mismatch');
    return this.register(actorId, proposal);
  }
  async beginReview(actorId: string, items: { reference: string; digest: string }[]) {
    const selected = items.map(({ reference, digest }) => ({ reference, digest }));
    if (selected.some(item => !/^wd_[a-f0-9]{40}$/.test(item.reference) || !/^[a-f0-9]{64}$/.test(item.digest))
      || new Set(selected.map(item => item.reference)).size !== selected.length) throw new ForbiddenException('Invalid withdrawal selection');
    const result = await this.authority('/internal/v1/withdrawals/challenge-batch', { userId: actorId, items: selected });
    const leftOut = result.leftOut as { reference: string; reason: string }[], proposal = result.proposal as ChallengeProposal | null;
    if (!proposal) return { challengeId: null, items: [], leftOut };
    // Only what was selected may be approved, whatever the gateway answered.
    if (proposal.purpose !== 'independent_review' || proposal.items.some(item => !selected.some(s => s.reference === item.reference && s.digest === item.digest))) throw new ForbiddenException('Withdrawal selection mismatch');
    return { ...await this.register(actorId, proposal), leftOut };
  }
  /** One key signs Auth's requests to the gateway and its proofs. */
  private signer(): { privateKey: string; keyId: string } {
    const privateKey = config.FINANCIAL_AUTH.SIGNING_PRIVATE_KEY;
    try { if (privateKey) return { privateKey, keyId: financialKeyId(privateKey) }; } catch { /* Reported below without key details. */ }
    throw new ServiceUnavailableException('Financial signing authority is not configured');
  }
  private keys(): Record<string, string> {
    try {
      const keys = JSON.parse(config.FINANCIAL_AUTH.AUTHORITY_PUBLIC_KEYS);
      if (!keys || Array.isArray(keys) || typeof keys !== 'object' || !Object.keys(keys).length
        || Object.values(keys).some(k => typeof k !== 'string')) throw new Error();
      return keys;
    } catch { throw new ServiceUnavailableException('Financial authorization trust is not configured'); }
  }
  /** Keyed and bound to one challenge, so a database copy alone cannot reveal or reuse a code. */
  private codeHash(challenge: { id: string; digest: string }, code: string) {
    const key = createHmac('sha256', Buffer.from(config.ENCRYPTION.KEY, 'hex')).update('withdrawal-email-code-v1').digest();
    return createHmac('sha256', key).update(`${challenge.id}:${challenge.digest}:${code}`).digest('hex');
  }
  private async lock(tx: any, actorId: string) {
    await tx.execute(sql`set local lock_timeout = '3s'`);
    await tx.execute(sql`set local statement_timeout = '5s'`);
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`financial-auth:${actorId}`},0))`);
  }
  private ofPurpose(purpose: string) { return sql`${schema.financialChallenges.proposal}->>'purpose' = ${purpose}`; }
  private async eligible(tx: any, challenge: FinancialChallenge, now: number): Promise<boolean> {
    const [user] = await tx.select().from(schema.users).where(eq(schema.users.id, challenge.actorId)).for('share');
    const [identity] = await tx.select().from(schema.financialIdentities).where(eq(schema.financialIdentities.userId, challenge.actorId)).for('share');
    if (user?.status !== 'ACTIVE' || !identity?.active || identity.personId !== challenge.personId
      || !identity.recoveryClearedAt || new Date(identity.recoveryClearedAt).getTime() > now) return false;
    if (challenge.purpose === 'owner_authorization') return user.isEmailVerified === true;
    // Financial review explicitly excludes inherited Ads grants.
    return user.mfaEnabled === true && (await schema.readPlatformRoles(tx, challenge.actorId, 'auth_finance', true)).includes('super_admin');
  }
  /** Wrong codes count across challenges, so asking for a new code never gives more guesses. */
  private async attemptsLeft(tx: any, challenge: FinancialChallenge, now: number): Promise<boolean> {
    const [attempts] = await tx.select({ count: sql<number>`coalesce(sum(${schema.financialChallenges.attempts}) filter (where ${schema.financialChallenges.consumedAt} is null),0)::integer` })
      .from(schema.financialChallenges).where(and(eq(schema.financialChallenges.actorId, challenge.actorId), this.ofPurpose(challenge.purpose),
        gte(schema.financialChallenges.createdAt, new Date(now - challengeLifetime(challenge.purpose)))));
    return Number.isSafeInteger(attempts?.count) && attempts.count < MAX_ATTEMPTS;
  }
  private challenge(p: ChallengeProposal, attempts = 0, consumed = false): FinancialChallenge {
    return { id: p.challengeId, actorId: p.actorId, personId: p.personId, purpose: p.purpose, environment: p.environment,
      policyVersion: p.policyVersion, items: p.items, expiresAt: p.expiresAt, attempts, consumed };
  }
  async register(actorId: string, proposal: ChallengeProposal) {
    const now = Date.now(), table = schema.financialChallenges;
    if (!verifyChallengeProposal(proposal, actorId, this.keys(), now)) throw new ForbiddenException('Withdrawal proposal is invalid or expired');
    const owner = proposal.purpose === 'owner_authorization', code = owner ? String(randomInt(1_000_000)).padStart(6, '0') : null;
    const { existing, address } = await this.db.transaction(async tx => {
      await this.lock(tx, actorId);
      const [existing] = await tx.select().from(table).where(eq(table.id, proposal.challengeId)).for('update');
      if (existing && (existing.actorId !== actorId || !proposalMessage(existing.proposal as ChallengeProposal).equals(proposalMessage(proposal)))) throw new ConflictException('Challenge identity mismatch');
      const challenge = this.challenge(proposal);
      if (!await this.eligible(tx, challenge, now)) throw new ForbiddenException('Financial authorization is unavailable for this account');
      if (!await this.attemptsLeft(tx, challenge, now)) throw tooMany(`Too many wrong codes. Try again in ${challengeLifetime(proposal.purpose) / 60_000} minutes.`);
      const [user] = await tx.select({ email: schema.users.email }).from(schema.users).where(eq(schema.users.id, actorId));
      if (!existing) {
        const recent = await tx.select({ createdAt: table.createdAt }).from(table).where(and(eq(table.actorId, actorId), this.ofPurpose(proposal.purpose),
          gte(table.createdAt, new Date(now - challengeLifetime(proposal.purpose))))).orderBy(desc(table.createdAt));
        if (owner && recent[0] && now - recent[0].createdAt.getTime() < RESEND_WAIT_MS) throw tooMany('Wait a minute before asking for another code.');
        if (recent.length >= (owner ? MAX_CODES : 20)) throw tooMany(owner ? 'You asked for too many codes. Try again in 10 minutes.' : 'Too many approvals started. Try again in a few minutes.');
        // Only the newest code works.
        await tx.update(table).set({ supersededAt: new Date(now) }).where(and(eq(table.actorId, actorId), this.ofPurpose(proposal.purpose), isNull(table.supersededAt), isNull(table.consumedAt)));
        await tx.insert(table).values({ id: proposal.challengeId, actorId, proposal, expiresAt: new Date(proposal.expiresAt), createdAt: new Date(now),
          codeHash: code && this.codeHash({ id: proposal.challengeId, digest: proposalDigest(proposal) }, code) });
      }
      return { existing, address: user.email };
    });
    if (code && !existing) {
      const { amountUsdCents, bankName, accountEnding } = proposal.items[0];
      if (!await this.email.sendWithdrawalCode({ email: address }, { code, amountUsdCents, bankName, accountEnding })) {
        await this.db.update(table).set({ supersededAt: new Date() }).where(and(eq(table.id, proposal.challengeId), isNull(table.supersededAt)));
        throw new ServiceUnavailableException('We could not send your code. Wait a minute, then try again.');
      }
    }
    return { challengeId: proposal.challengeId, purpose: proposal.purpose, environment: proposal.environment, expiresAt: proposal.expiresAt, consumed: !!existing?.consumedAt,
      items: proposal.items.map(({ reference, digest, amountUsdCents, minimumKobo, bankName, accountEnding }) => ({ reference, digest, amountUsdCents, minimumKobo, bankName, accountEnding })),
      ...(owner ? { sentTo: maskEmail(address), resendAt: now + RESEND_WAIT_MS } : {}) };
  }
  async confirm(actorId: string, id: string, code: string) {
    const { privateKey, keyId } = this.signer(), table = schema.financialChallenges;
    const issuer = new FinancialProofIssuer({ transaction: work => this.db.transaction(async tx => {
      await this.lock(tx, actorId);
      return work({
        loadForUpdate: async challengeId => {
          const [row] = await tx.select().from(table).where(and(eq(table.id, challengeId), eq(table.actorId, actorId))).for('update');
          if (!row || row.supersededAt) return null;
          const p = row.proposal as ChallengeProposal;
          if (!verifyChallengeProposal(p, actorId, this.keys(), Date.now())) return null;
          return this.challenge(p, row.attempts, !!row.consumedAt);
        },
        eligible: async (c, now) => await this.eligible(tx, c, now) && this.attemptsLeft(tx, c, now),
        incrementAttempts: async challengeId => { await tx.update(table).set({ attempts: sql`${table.attempts}+1` }).where(eq(table.id, challengeId)); },
        consumeEmailCode: async (challenge, value) => {
          const [row] = await tx.select({ codeHash: table.codeHash }).from(table).where(eq(table.id, challenge.id));
          if (!row?.codeHash) return false;
          return timingSafeEqual(Buffer.from(row.codeHash, 'hex'), Buffer.from(this.codeHash({ id: challenge.id, digest: proposalDigest(challenge) }, value), 'hex'));
        },
        consumeFinancialTotp: (actor, value, now) => this.mfa.consumeFinancialTotp(tx, actor, value, now),
        complete: async (challengeId, proof) => { await tx.update(table).set({ proof, consumedAt: new Date() }).where(eq(table.id, challengeId)); },
      });
    }) }, keyId, privateKey);
    try { return await issuer.confirm(actorId, id, code); }
    catch (error) {
      if (error instanceof Error && error.message === 'Transaction authorization rejected or expired') throw new ForbiddenException({ statusCode: 403, code: 'CODE_REJECTED', message: 'That code is wrong or has expired' });
      throw new ServiceUnavailableException('Financial authorization could not be confirmed');
    }
  }
  /** Lost responses recover the same proof, never mint a second authorization or consume another code. */
  async read(actorId: string, id: string) {
    return this.db.transaction(async tx => {
      await this.lock(tx, actorId);
      const [row] = await tx.select().from(schema.financialChallenges).where(and(eq(schema.financialChallenges.id, id), eq(schema.financialChallenges.actorId, actorId))).for('share');
      if (!row || row.supersededAt) throw new ForbiddenException('Financial challenge is unavailable');
      const proposal = row.proposal as ChallengeProposal;
      const now = Date.now();
      if (!verifyChallengeProposal(proposal, actorId, this.keys(), now)
        || !await this.eligible(tx, this.challenge(proposal), now)) throw new ForbiddenException('Financial challenge is unavailable or expired');
      return { challengeId: id, expiresAt: proposal.expiresAt, state: row.consumedAt ? 'confirmed' : 'awaiting_confirmation', proof: row.proof || null };
    });
  }
}
