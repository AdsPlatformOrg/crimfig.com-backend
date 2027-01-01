import { ConflictException, HttpException, Inject, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import * as schema from '@crimfig/database/schema';
import { billingExchangeRates as rates, billingRateChecks as checks, queueSecurityEmail } from '@crimfig/database/schema';
import { and, desc, eq, isNull, or, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { DATABASE_TOKEN } from '../database/database.module';
import { ExchangeRateService } from './exchange-rate.service';
import { buyMicros, CrimfigRate, crimfigRate, providerRate, RATE_CHECK_MS, RATE_MANUAL_MS, RATE_MAX_AGE_MS, RATE_RETRY_MS, rateMicros, rateProblem, rateText, sellMicros, withdrawalRate } from './crimfig-rate';

type Db = Pick<NodePgDatabase<typeof schema>, 'select'>;
const PROVIDER_URL = 'https://api.monierate.com/core/rates/latest.json?base=USD&quote=NGN&market=parallel';
const ofProvider = eq(rates.source, 'monierate');
/** Staging has no key, to save money (JED, 2027-01-01). Test money there is priced from the free official rate. Everywhere else no key means no new rate. */
const onStaging = () => process.env.RAILWAY_ENVIRONMENT_NAME === 'staging';
const standIn = (official: bigint) => ({ status: 'success', standIn: 'staging', data: { base: 'USD', market: 'parallel', rates: Number(rateText(official)), timestamp: Date.now() } });

/**
 * PLAN-0200. The one rate that prices payments and withdrawals. A rate problem stops neither (JED, 2026-12-31): both go on at the
 * last good rate, and administrators are told. In production nothing falls back to another source, and its name stays out of every answer.
 */
@Injectable()
export class CrimfigRateService {
  private readonly logger = new Logger(CrimfigRateService.name);
  constructor(@Inject(DATABASE_TOKEN) private readonly db: NodePgDatabase<typeof schema>, private readonly official: ExchangeRateService) {}

  private async newest(db: Db) { return (await db.select().from(rates).where(ofProvider).orderBy(desc(rates.fetchedAt)).limit(1))[0]; }
  /** For withdrawals and the naira shown for a wallet. Null only before the first good rate. Never calls the provider, so it is safe inside a transaction. */
  async currentOrNull(db: Db = this.db): Promise<CrimfigRate | null> {
    const accepted = await this.payment(db);
    const [row] = await db.select().from(rates).where(and(ofProvider, or(isNull(rates.refusedReason), eq(rates.refusedReason, 'sudden_change')))).orderBy(desc(rates.fetchedAt)).limit(1);
    return withdrawalRate(accepted, crimfigRate(row, true));
  }
  async current(db: Db = this.db): Promise<CrimfigRate> {
    const rate = await this.currentOrNull(db);
    if (!rate) throw new ServiceUnavailableException({ statusCode: 503, code: 'RATE_PAUSED', message: 'The CrimFig rate is not available right now. Try again later.' });
    return rate;
  }
  /** For payments to CrimFig, however old the last good rate is. Null only before the first good rate. */
  async payment(db: Db = this.db): Promise<CrimfigRate | null> {
    const [row] = await db.select().from(rates).where(and(ofProvider, isNull(rates.refusedReason))).orderBy(desc(rates.fetchedAt)).limit(1);
    return crimfigRate(row);
  }
  /** The same two for a customer who is here now. Only a customer who finds no rate at all makes a request. */
  async forPayer(): Promise<CrimfigRate | null> { return await this.payment() ?? this.first(() => this.payment()); }
  async forVisitor(): Promise<CrimfigRate | null> { return await this.currentOrNull() ?? this.first(() => this.currentOrNull()); }
  private async first(read: () => Promise<CrimfigRate | null>) {
    try { await this.refresh(RATE_CHECK_MS); } catch { this.logger.warn('The first CrimFig rate could not be loaded'); }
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
  private async lastAcceptedMid() {
    const [row] = await this.db.select({ mid: rates.usdToNgn }).from(rates).where(and(ofProvider, isNull(rates.refusedReason))).orderBy(desc(rates.fetchedAt)).limit(1);
    return row ? rateMicros(row.mid) : null;
  }

  /** Why the newest answer is not in use, or that the last good rate is old. Null when all is well. */
  private async problem(): Promise<string | null> {
    const newest = await this.newest(this.db), last = await this.payment();
    if (newest?.refusedReason) return newest.refusedReason;
    return !last ? 'no_rate' : Date.now() - last.providerUpdatedAt.getTime() >= RATE_MAX_AGE_MS ? 'last_rate_too_old' : null;
  }
  /** The worker calls this, so administrators hear once a day when there is no usable rate at all. Every failed check has its own notice. */
  async alertProblem(): Promise<string | null> {
    const reason = await this.problem();
    if (!onStaging() && (reason === 'no_rate' || reason === 'last_rate_too_old')) await queueSecurityEmail(this.db, { key: `rate-problem:${reason}:${new Date().toISOString().slice(0, 10)}`, kind: 'rate_problem', userId: null, detail: { reason } });
    return reason;
  }

  async adminStatus() {
    const newest = await this.newest(this.db), pay = await this.payment(), withdraw = await this.currentOrNull();
    const [check] = await this.db.select().from(checks).where(eq(checks.source, 'monierate'));
    return { problem: await this.problem(), buyRate: pay?.buy ?? null, sellRate: withdraw?.sell ?? null, providerUpdatedAt: pay?.providerUpdatedAt ?? null, lastCheckedAt: check?.attemptedAt ?? null,
      // Only a sudden change can be accepted by a person. The other limits have no exception.
      waiting: newest?.refusedReason === 'sudden_change' ? { rateId: newest.id, buyRate: Number(newest.buyRate), sellRate: Number(newest.sellRate), officialRate: Number(newest.officialRate),
        lastBuyRate: pay?.buy ?? null, lastSellRate: pay?.sell ?? null } : null };
  }
  /** One paid request made by an administrator. The new rate must pass the same checks as an automatic one. */
  async checkNow(actorId: string) {
    const before = await this.payment();
    let outcome: Awaited<ReturnType<CrimfigRateService['ask']>>;
    try { outcome = await this.ask(RATE_MANUAL_MS, RATE_MANUAL_MS, actorId); }
    catch { this.logger.warn(`A rate check by administrator ${actorId} failed`); throw new ServiceUnavailableException('A new rate could not be loaded. The last good rate stays in use. Try again in a minute.'); }
    if (outcome === 'off') throw new ServiceUnavailableException('Rate checks are not set up yet.');
    if (outcome === 'not_due') throw new HttpException('The rate was checked less than a minute ago. Wait a minute, then try again.', 429);
    return { before: before && { buyRate: before.buy, sellRate: before.sell }, status: await this.adminStatus() };
  }
  /** Adds a new row for the accepted rate. The refused row stays as the record of what was refused. */
  async accept(actorId: string, rateId: string) {
    const official = rateMicros((await this.official.getUsdToNgnRate()).rate);
    return this.db.transaction(async tx => {
      await tx.execute(sql`set local lock_timeout = '5s'`);
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('crimfig-rate-accept', 0))`);
      const newest = await this.newest(tx);
      if (!newest || !(await tx.select({ id: rates.id }).from(rates).where(and(eq(rates.id, rateId), ofProvider)))[0]) throw new NotFoundException('Rate not found');
      if (newest.id !== rateId || newest.refusedReason !== 'sudden_change') throw new ConflictException('This rate is no longer waiting. Refresh the page.');
      const quote = providerRate(newest.rawMainResponse);
      const problem = quote && rateProblem(quote, official, null, Date.now());
      if (!quote || problem) throw new ConflictException('This rate is outside the other safety limits, so it cannot be accepted');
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
