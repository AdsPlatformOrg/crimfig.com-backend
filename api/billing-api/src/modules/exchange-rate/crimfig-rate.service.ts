import { BadRequestException, ConflictException, ForbiddenException, HttpException, Inject, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { moneyActionDigest } from '@crimfig/shared';
import * as schema from '@crimfig/database/schema';
import { adminActionConfirmations as confirmations, billingExchangeRates as rates, billingRateChecks as checks, billingRateProposals as proposals, financialIdentities as identities, queueSecurityEmail, readPlatformAccounts, readPlatformRoles, users } from '@crimfig/database/schema';
import { and, desc, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { DATABASE_TOKEN } from '../database/database.module';
import { ExchangeRateService } from './exchange-rate.service';
import { buyMicros, CrimfigRate, crimfigRate, inUse, ManualRate, manualConcern, providerRate, RATE_CHECK_MS, RATE_LIFETIME_MS, RATE_MANUAL_MAX_TIMES, RATE_MANUAL_MS, RATE_PROPOSAL_MS, RATE_RETRY_MS, rateMicros, rateProblem, rateText, sellMicros, withdrawalRate } from './crimfig-rate';

type Db = Pick<NodePgDatabase<typeof schema>, 'select'>;
const PROVIDER_URL = 'https://api.monierate.com/core/rates/latest.json?base=USD&quote=NGN&market=parallel';
/** Rates from the provider, and rates that one Platform Admin entered and another approved. The newest good one counts. */
const ofProvider = inArray(rates.source, ['monierate', 'manual']);
/** Staging has no key, to save money (JED, 2027-01-01). Test money there is priced from the free official rate. Everywhere else no key means no new rate. */
const onStaging = () => process.env.RAILWAY_ENVIRONMENT_NAME === 'staging';
const standIn = (official: bigint) => ({ status: 'success', standIn: 'staging', data: { base: 'USD', market: 'parallel', rates: Number(rateText(official)), timestamp: Date.now() } });

/**
 * PLAN-0200. The one rate that prices payments and withdrawals. After a rate problem both go on at the last good rate for 5 days. Then
 * new ones wait until a good rate arrives or one Platform Admin enters one and another approves it (JED, 2027-01-01). Administrators are told. In production nothing
 * falls back to another source, and its name stays out of every answer.
 */
@Injectable()
export class CrimfigRateService {
  private readonly logger = new Logger(CrimfigRateService.name);
  constructor(@Inject(DATABASE_TOKEN) private readonly db: NodePgDatabase<typeof schema>, private readonly official: ExchangeRateService) {}

  private async newest(db: Db) { return (await db.select().from(rates).where(ofProvider).orderBy(desc(rates.fetchedAt)).limit(1))[0]; }
  /** For withdrawals and the naira shown for a wallet. Null before the first good rate and after 5 days without a new one. Never calls the provider, so it is safe inside a transaction. */
  async currentOrNull(db: Db = this.db): Promise<CrimfigRate | null> {
    const accepted = await this.lastGood(db);
    const [row] = await db.select().from(rates).where(and(ofProvider, or(isNull(rates.refusedReason), eq(rates.refusedReason, 'sudden_change')))).orderBy(desc(rates.fetchedAt)).limit(1);
    return withdrawalRate(accepted, crimfigRate(row, true));
  }
  async current(db: Db = this.db): Promise<CrimfigRate> {
    const rate = await this.currentOrNull(db);
    if (!rate) throw new ServiceUnavailableException({ statusCode: 503, code: 'RATE_PAUSED', message: 'The CRIMFIG rate is not available right now. Try again later.' });
    return rate;
  }
  /** For new payments to CrimFig. Null before the first good rate and after 5 days without a new one. */
  async payment(db: Db = this.db): Promise<CrimfigRate | null> { return inUse(await this.lastGood(db)); }
  /** However old it is. Only to credit money that is already paid, and to show administrators. */
  async lastGood(db: Db = this.db): Promise<CrimfigRate | null> {
    const [row] = await db.select().from(rates).where(and(ofProvider, isNull(rates.refusedReason))).orderBy(desc(rates.fetchedAt)).limit(1);
    return crimfigRate(row);
  }
  /** The same two for a customer who is here now. Only a customer who finds no usable rate makes a request. */
  async forPayer(): Promise<CrimfigRate | null> { return await this.payment() ?? this.first(() => this.payment()); }
  async forVisitor(): Promise<CrimfigRate | null> { return await this.currentOrNull() ?? this.first(() => this.currentOrNull()); }
  private async first(read: () => Promise<CrimfigRate | null>) {
    try { await this.refresh(RATE_CHECK_MS); } catch { this.logger.warn('A CrimFig rate could not be loaded for a waiting customer'); }
    return read();
  }

  /** Asks the provider when the last request is older than `maxAgeMs`. The claim commits first, so many copies and visitors make one paid request. */
  async refresh(maxAgeMs: number): Promise<boolean> { return await this.ask(maxAgeMs, Math.min(maxAgeMs, RATE_RETRY_MS)) === 'saved'; }
  private async ask(maxAgeMs: number, retryMs: number, requestedBy: string | null = null): Promise<'saved' | 'refused' | 'not_due' | 'off'> {
    const key = process.env.MONIERATE_API_KEY;
    const free = !key && onStaging();
    if (!free && !/^[\x21-\x7e]{8,300}$/.test(key ?? '')) return 'off';
    const [last] = await this.db.select().from(checks).where(eq(checks.source, 'monierate'));
    const due = (check: { attemptedAt: Date; outcome: string }) => Date.now() - check.attemptedAt.getTime() >= (['saved', 'refused'].includes(check.outcome) ? maxAgeMs : retryMs);
    if (last && !due(last)) return 'not_due';
    // Without the official rate the answer could not be checked, so it is not paid for.
    let official: bigint;
    // Nothing was asked for yet, so this can repeat every few minutes. One notice covers each 2 hours.
    try { official = rateMicros((await this.official.getUsdToNgnRate()).rate); } catch (error) { await this.reportFailure('official_rate_missing', error, String(Math.floor(Date.now() / RATE_RETRY_MS))); throw error; }
    const claimed = await this.db.insert(checks).values({ source: 'monierate', attemptedAt: sql`clock_timestamp()` as any, outcome: 'started' })
      .onConflictDoUpdate({ target: checks.source, set: { attemptedAt: sql`clock_timestamp()`, outcome: 'started' },
        setWhere: sql`${checks.attemptedAt} <= clock_timestamp() - (case when ${checks.outcome} in ('saved', 'refused') then ${maxAgeMs}::bigint else ${retryMs}::bigint end) * interval '1 millisecond'` })
      .returning({ source: checks.source });
    if (!claimed.length) return 'not_due';
    try {
      const raw = free ? standIn(official) : await this.fromProvider(key!), quote = providerRate(raw);
      if (!quote) throw new Error('Invalid rate answer');
      const problem = rateProblem(quote, official, await this.lastAcceptedMid(), Date.now());
      await this.db.transaction(async tx => {
        await this.lock(tx);
        if (!problem) await this.overtakeProposal(tx);
        await tx.insert(rates).values({ source: 'monierate', usdToNgn: rateText(quote.mid), buyRate: rateText(buyMicros(quote.mid)), sellRate: rateText(sellMicros(quote.mid)),
          officialRate: rateText(official), providerUpdatedAt: new Date(quote.updatedAt), refusedReason: problem, requestedBy, rawMainResponse: raw, fetchedAt: new Date() });
        await tx.update(checks).set({ outcome: problem ? 'refused' : 'saved' }).where(eq(checks.source, 'monierate'));
      });
      if (problem) { this.logger.error(`CrimFig rate refused: ${problem}`); await this.reportFailure(problem, new Error(`The new rate was refused: ${problem}`)); }
      return problem ? 'refused' : 'saved';
    } catch (error) {
      await this.db.update(checks).set({ outcome: 'failed' }).where(eq(checks.source, 'monierate')).catch(() => undefined);
      await this.reportFailure('check_failed', error);
      throw error;
    }
  }
  /** Tells administrators about every failed check, with the time and the stack trace (JED, 2027-01-01). Staging stays silent, and the key is never included. */
  private async reportFailure(reason: string, error: unknown, once: string = randomUUID()) {
    if (onStaging()) return;
    const key = process.env.MONIERATE_API_KEY, text = (e: unknown) => e instanceof Error ? e.stack ?? e.message : String(e);
    const cause = error instanceof Error ? error.cause : undefined, full = cause === undefined ? text(error) : `${text(error)}\nCause: ${text(cause)}`;
    const stack = (key ? full.split(key).join('[hidden]') : full).slice(0, 4000);
    try { await queueSecurityEmail(this.db, { key: `rate-check-failed:${reason}:${once}`, kind: 'rate_check_failed', userId: null, detail: { reason, failedAt: new Date().toISOString(), stack } }); }
    catch { this.logger.error('A failed rate check could not be reported to administrators'); }
  }
  private async fromProvider(key: string) {
    const response = await fetch(PROVIDER_URL, { redirect: 'error', signal: AbortSignal.timeout(5000), headers: { api_key: key, Accept: 'application/json' } });
    if (!response.ok) throw new Error('Rate provider unavailable');
    return response.json();
  }
  private async lastAcceptedMid(db: Db = this.db) {
    const [row] = await db.select({ mid: rates.usdToNgn }).from(rates).where(and(ofProvider, isNull(rates.refusedReason))).orderBy(desc(rates.fetchedAt)).limit(1);
    return row ? rateMicros(row.mid) : null;
  }

  /** Why the newest answer is not in use, or that the last good rate is old. Null when all is well. */
  private async problem(): Promise<string | null> {
    const newest = await this.newest(this.db), last = await this.lastGood();
    return newest?.refusedReason ?? (!last ? 'no_rate' : !inUse(last) ? 'last_rate_too_old' : null);
  }
  /** The worker calls this, so administrators hear once a day while payments and withdrawals are paused. Every failed check has its own notice. */
  async alertProblem(): Promise<string | null> {
    const last = await this.lastGood(), paused = !last ? 'no_rate' : !inUse(last) ? 'last_rate_too_old' : null, reason = paused ?? await this.problem();
    if (!onStaging() && paused) await queueSecurityEmail(this.db, { key: `rate-problem:${reason}:${new Date().toISOString().slice(0, 10)}`, kind: 'rate_problem', userId: null, detail: { reason: paused } });
    return reason;
  }

  async adminStatus(actorId: string) {
    const newest = await this.newest(this.db), last = await this.lastGood(), pay = inUse(last), withdraw = await this.currentOrNull();
    const proposal = await this.waitingProposal(this.db, last);
    const [check] = await this.db.select().from(checks).where(eq(checks.source, 'monierate'));
    return { problem: await this.problem(), buyRate: pay?.buy ?? null, sellRate: withdraw?.sell ?? null, providerUpdatedAt: last?.providerUpdatedAt ?? null, lastCheckedAt: check?.attemptedAt ?? null,
      // Only a sudden change can be accepted by a person. The other limits have no exception.
      waiting: newest?.refusedReason === 'sudden_change' ? { rateId: newest.id, buyRate: Number(newest.buyRate), sellRate: Number(newest.sellRate), officialRate: Number(newest.officialRate),
        lastBuyRate: last?.buy ?? null, lastSellRate: last?.sell ?? null } : null,
      paused: !pay, canSet: this.canSet(last) && !proposal, proposal: proposal && await this.proposalView(proposal, actorId, last), officialRate: this.canSet(last) ? await this.official.getUsdToNgnRate().then(quote => quote.rate, () => null) : null, last: last && await this.described(last) };
  }
  /** A healthy rate is never replaced by hand: only a missing one, one over a day old, or one that was set by hand. */
  private canSet(last: CrimfigRate | null) { return !last || last.manual === true || Date.now() - last.providerUpdatedAt.getTime() >= RATE_LIFETIME_MS; }
  private async described(rate: CrimfigRate) {
    const [row] = await this.db.select().from(rates).where(eq(rates.id, rate.rateId)), ids = rate.manual ? [row.requestedBy!, row.acceptedBy!] : [];
    const people = ids.length ? await this.db.select({ id: users.id, email: users.email }).from(users).where(inArray(users.id, ids)) : [], name = (id: string) => people.find(p => p.id === id)?.email ?? null;
    return { rateId: rate.rateId, rate: Number(row.usdToNgn), buyRate: rate.buy, sellRate: rate.sell, at: rate.providerUpdatedAt, manual: rate.manual === true, enteredBy: rate.manual ? name(ids[0]) : null, approvedBy: rate.manual ? name(ids[1]) : null };
  }
  private async lock(tx: any) {
    await tx.execute(sql`set local lock_timeout = '5s'`);
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('crimfig-rate-accept', 0))`);
  }
  /** Uses one authenticator code for exactly these details, in the caller's transaction. */
  private async useCode(tx: any, actorId: string, requestId: string, kind: 'rate_set' | 'rate_approve', digest: string) {
    const [used] = await tx.update(confirmations).set({ usedAt: sql`clock_timestamp()` }).where(and(eq(confirmations.requestId, requestId), eq(confirmations.userId, actorId),
      eq(confirmations.kind, kind), eq(confirmations.digest, digest), isNull(confirmations.usedAt), gt(confirmations.expiresAt, sql`clock_timestamp()`))).returning({ id: confirmations.requestId });
    if (!used) throw new ForbiddenException({ statusCode: 403, code: 'CONFIRMATION_REQUIRED', message: 'Confirm this rate with a new code from your authenticator app.' });
  }
  /** Two accounts of one person count as the same administrator. An account with no record yet is its own person. */
  private async samePerson(db: Db, one: string, two: string) {
    if (one === two) return true;
    const people = await db.select({ person: identities.personId }).from(identities).where(inArray(identities.userId, [one, two]));
    return people.length === 2 && people[0].person === people[1].person;
  }
  /** The rate entered by hand that waits for approval. One that ended or was overtaken by a newer rate does not count. */
  private async waitingProposal(db: Db, last: CrimfigRate | null) {
    const [row] = await db.select().from(proposals).where(eq(proposals.status, 'waiting'));
    return row && row.expiresAt.getTime() > Date.now() && row.replacesRateId === (last?.rateId ?? null) ? row : null;
  }
  private async proposalView(row: typeof proposals.$inferSelect, actorId: string, last: CrimfigRate | null) {
    const [by] = await this.db.select({ email: users.email }).from(users).where(eq(users.id, row.enteredBy)), mid = rateMicros(row.rate);
    return { id: row.id, rate: Number(row.rate), buyRate: Number(rateText(buyMicros(mid))), sellRate: Number(rateText(sellMicros(mid))), lastRate: last ? (await this.described(last)).rate : null,
      officialRate: row.officialRate === null ? null : Number(row.officialRate), largeChange: row.largeChange, enteredBy: by?.email ?? 'An administrator', enteredAt: row.enteredAt, expiresAt: row.expiresAt,
      own: row.enteredBy === actorId, canApprove: !await this.samePerson(this.db, row.enteredBy, actorId) };
  }
  /**
   * One Platform Admin enters the rate. It does nothing until another one approves it (JED, 2027-01-01). Only one can wait at a time.
   * Sending the same request again changes nothing.
   */
  async propose(actorId: string, input: { requestId: string; rate: string; replaces: string | null; largeChange: boolean }) {
    const digest = moneyActionDigest('rate_set', { rate: input.rate, replaces: input.replaces, largeChange: input.largeChange });
    if (!digest) throw new BadRequestException('Enter a rate in naira for $1, with at most 2 decimals');
    const mid = rateMicros(input.rate), official = await this.official.getUsdToNgnRate().then(quote => rateMicros(quote.rate), () => null);
    return this.db.transaction(async tx => {
      await this.lock(tx);
      const [done] = await tx.select().from(proposals).where(eq(proposals.id, input.requestId));
      if (done) {
        if (done.enteredBy !== actorId || rateMicros(done.rate) !== mid) throw new ConflictException('This request was already used. Start again.');
        return { id: done.id, status: done.status };
      }
      const last = await this.lastGood(tx), lastMid = await this.lastAcceptedMid(tx);
      if ((last?.rateId ?? null) !== input.replaces) throw new ConflictException('The rate changed while you were typing. Refresh the page.');
      if (!this.canSet(last)) throw new ConflictException('The automatic rate is less than a day old, so it stays in use');
      if (await this.waitingProposal(tx, last)) throw new ConflictException('Another rate is already waiting for approval. Refresh the page.');
      const concern = manualConcern(mid, lastMid, official);
      if (concern === 'refused') throw new BadRequestException(last || official ? `This rate is more than ${RATE_MANUAL_MAX_TIMES} times above or below the last one. Check the number.` : 'There is no other rate to compare this with yet. Try again later.');
      if (concern && !input.largeChange) throw new ConflictException({ statusCode: 409, code: 'LARGE_CHANGE', message: 'This rate is far from the last one or from the official rate. Check it, then confirm it.' });
      const others: string[] = [];
      for (const id of await readPlatformAccounts(tx, 'super_admin', 'billing')) if (!await this.samePerson(tx, id, actorId)) others.push(id);
      if (!others.length) throw new ConflictException('No other Platform Admin can approve this rate. Give someone Platform Admin access for Billing first.');
      await this.useCode(tx, actorId, input.requestId, 'rate_set', digest);
      await tx.update(proposals).set({ status: 'expired', decidedAt: new Date() }).where(eq(proposals.status, 'waiting'));
      const now = new Date();
      await tx.insert(proposals).values({ id: input.requestId, rate: rateText(mid), replacesRateId: input.replaces, officialRate: official === null ? null : rateText(official), largeChange: concern !== null,
        enteredBy: actorId, enteredAt: now, expiresAt: new Date(now.getTime() + RATE_PROPOSAL_MS) });
      if (!onStaging()) for (const userId of others) await queueSecurityEmail(tx, { key: `rate-approval-needed:${input.requestId}:${userId}`, kind: 'rate_approval_needed', userId,
        detail: { rate: Number(rateText(mid)), ...(lastMid === null ? {} : { previousRate: Number(rateText(lastMid)) }) } });
      return { id: input.requestId, status: 'waiting' };
    });
  }
  /** Another Platform Admin, with their own code. The rate then counts as the newest one, so the 5 days start again, until the next good automatic rate. */
  async approve(actorId: string, proposalId: string, requestId: string) {
    const official = await this.official.getUsdToNgnRate().then(quote => rateMicros(quote.rate), () => null);
    return this.db.transaction(async tx => {
      await this.lock(tx);
      const [row] = await tx.select().from(proposals).where(eq(proposals.id, proposalId)).for('update');
      if (!row) throw new NotFoundException('Rate not found');
      if (await this.samePerson(tx, row.enteredBy, actorId)) throw new ForbiddenException('Another Platform Admin must approve this rate');
      if (row.status === 'approved' && row.decidedBy === actorId) {
        const [saved] = await tx.select().from(rates).where(eq(rates.id, row.rateId!)); return { rateId: saved.id, buyRate: Number(saved.buyRate), sellRate: Number(saved.sellRate) };
      }
      const last = await this.lastGood(tx), lastMid = await this.lastAcceptedMid(tx);
      if ((await this.waitingProposal(tx, last))?.id !== row.id || !this.canSet(last)) throw new ConflictException('This rate is no longer waiting. Refresh the page.');
      if (!(await readPlatformRoles(tx, row.enteredBy, 'billing')).includes('super_admin')) throw new ConflictException('The person who entered this rate is no longer a Platform Admin. Cancel it and enter it again.');
      const mid = rateMicros(row.rate);
      if (manualConcern(mid, lastMid, official) === 'refused') throw new ConflictException('This rate is too far from the last one. Cancel it and enter it again.');
      await this.useCode(tx, actorId, requestId, 'rate_approve', moneyActionDigest('rate_approve', { proposalId: row.id, rate: Number(row.rate).toFixed(2) })!);
      const now = new Date(), raw: ManualRate = { setBy: row.enteredBy, approvedBy: actorId, proposalId: row.id, rate: rateText(mid), setAt: now.getTime(), previous: last && { rateId: last.rateId, rate: rateText(lastMid!) } };
      const [saved] = await tx.insert(rates).values({ source: 'manual', usdToNgn: rateText(mid), buyRate: rateText(buyMicros(mid)), sellRate: rateText(sellMicros(mid)), officialRate: official === null ? null : rateText(official),
        providerUpdatedAt: now, rawMainResponse: raw, acceptedBy: actorId, requestedBy: row.enteredBy, fetchedAt: now }).returning();
      await tx.update(proposals).set({ status: 'approved', decidedBy: actorId, decidedAt: now, rateId: saved.id }).where(eq(proposals.id, row.id));
      if (!onStaging()) await queueSecurityEmail(tx, { key: `rate-set:${row.id}`, kind: 'rate_set_by_hand', userId: null, detail: { rate: Number(saved.usdToNgn), ...(lastMid === null ? {} : { previousRate: Number(rateText(lastMid)) }) } });
      return { rateId: saved.id, buyRate: Number(saved.buyRate), sellRate: Number(saved.sellRate) };
    });
  }
  /** Any Platform Admin can stop a waiting rate. This changes no price, so it needs no code. */
  async cancelProposal(actorId: string, proposalId: string) {
    return this.db.transaction(async tx => {
      await this.lock(tx);
      const [row] = await tx.update(proposals).set({ status: 'cancelled', decidedBy: actorId, decidedAt: new Date() }).where(and(eq(proposals.id, proposalId), eq(proposals.status, 'waiting'))).returning();
      const [now] = row ? [row] : await tx.select().from(proposals).where(eq(proposals.id, proposalId));
      if (!now) throw new NotFoundException('Rate not found');
      if (now.status === 'approved') throw new ConflictException('This rate was already approved. Refresh the page.');
      return { id: now.id, status: now.status };
    });
  }
  /** A good automatic rate ends a wait for approval. The caller holds the lock. */
  private async overtakeProposal(tx: any) { await tx.update(proposals).set({ status: 'overtaken', decidedAt: new Date() }).where(eq(proposals.status, 'waiting')); }
  /** One paid request made by an administrator. The new rate must pass the same checks as an automatic one. */
  async checkNow(actorId: string) {
    const before = await this.payment();
    let outcome: Awaited<ReturnType<CrimfigRateService['ask']>>;
    try { outcome = await this.ask(RATE_MANUAL_MS, RATE_MANUAL_MS, actorId); }
    catch { this.logger.warn(`A rate check by administrator ${actorId} failed`); throw new ServiceUnavailableException('A new rate could not be loaded, so nothing changed. Try again in a minute.'); }
    if (outcome === 'off') throw new ServiceUnavailableException('Rate checks are not set up yet.');
    if (outcome === 'not_due') throw new HttpException('The rate was checked less than a minute ago. Wait a minute, then try again.', 429);
    return { before: before && { buyRate: before.buy, sellRate: before.sell }, status: await this.adminStatus(actorId) };
  }
  /** Adds a new row for the accepted rate. The refused row stays as the record of what was refused. */
  async accept(actorId: string, rateId: string) {
    const official = rateMicros((await this.official.getUsdToNgnRate()).rate);
    return this.db.transaction(async tx => {
      await this.lock(tx);
      const newest = await this.newest(tx);
      if (!newest || !(await tx.select({ id: rates.id }).from(rates).where(and(eq(rates.id, rateId), ofProvider)))[0]) throw new NotFoundException('Rate not found');
      if (newest.id !== rateId || newest.refusedReason !== 'sudden_change') throw new ConflictException('This rate is no longer waiting. Refresh the page.');
      const quote = providerRate(newest.rawMainResponse);
      const problem = quote && rateProblem(quote, official, null, Date.now());
      if (!quote || problem) throw new ConflictException('This rate is outside the other safety limits, so it cannot be accepted');
      await this.overtakeProposal(tx);
      const [saved] = await tx.insert(rates).values({ source: 'monierate', usdToNgn: newest.usdToNgn, buyRate: newest.buyRate, sellRate: newest.sellRate, officialRate: rateText(official),
        providerUpdatedAt: newest.providerUpdatedAt, rawMainResponse: newest.rawMainResponse, acceptedBy: actorId, requestedBy: newest.requestedBy, fetchedAt: new Date() }).returning();
      return { rateId: saved.id, buyRate: Number(saved.buyRate), sellRate: Number(saved.sellRate) };
    });
  }
  async history(limit: number) {
    return this.db.select({ id: rates.id, buyRate: rates.buyRate, sellRate: rates.sellRate, fetchedAt: rates.fetchedAt }).from(rates)
      .where(and(ofProvider, isNull(rates.refusedReason))).orderBy(desc(rates.fetchedAt)).limit(limit);
  }
}
