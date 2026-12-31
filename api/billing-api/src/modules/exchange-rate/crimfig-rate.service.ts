import { ConflictException, Inject, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import * as schema from '@crimfig/database/schema';
import { billingExchangeRates as rates, billingRateChecks as checks, queueSecurityEmail } from '@crimfig/database/schema';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { DATABASE_TOKEN } from '../database/database.module';
import { ExchangeRateService } from './exchange-rate.service';
import { buyMicros, CrimfigRate, crimfigRate, providerRate, RATE_RETRY_MS, RATE_VISIT_AGE_MS, rateMicros, rateProblem, rateText, sellMicros } from './crimfig-rate';

type Db = Pick<NodePgDatabase<typeof schema>, 'select'>;
const PROVIDER_URL = 'https://api.monierate.com/core/rates/latest.json?base=USD&quote=NGN&market=parallel';
const ofProvider = eq(rates.source, 'monierate');

/**
 * PLAN-0200. The one rate that prices payments and withdrawals. While the newest answer is refused, or the provider's own
 * time is a day old, withdrawals pause and payments to CrimFig continue at the last good rate (JED, 2026-12-31: customers must
 * not wait, and CrimFig absorbs the difference). Nothing falls back to another source, and its name stays out of every answer.
 */
@Injectable()
export class CrimfigRateService {
  private readonly logger = new Logger(CrimfigRateService.name);
  constructor(@Inject(DATABASE_TOKEN) private readonly db: NodePgDatabase<typeof schema>, private readonly official: ExchangeRateService) {}

  private async newest(db: Db) { return (await db.select().from(rates).where(ofProvider).orderBy(desc(rates.fetchedAt)).limit(1))[0]; }
  /** The rate for withdrawals, or null while they are paused. Never calls the provider, so it is safe inside a transaction. */
  async currentOrNull(db: Db = this.db): Promise<CrimfigRate | null> { return crimfigRate(await this.newest(db), Date.now()); }
  async current(db: Db = this.db): Promise<CrimfigRate> {
    const rate = await this.currentOrNull(db);
    if (!rate) throw new ServiceUnavailableException({ statusCode: 503, code: 'RATE_PAUSED', message: 'The CrimFig rate is not available right now. Try again later.' });
    return rate;
  }
  /** For payments to CrimFig, however old the last good rate is. Null only before the first good rate. */
  async payment(db: Db = this.db): Promise<CrimfigRate | null> { return await this.currentOrNull(db) ?? this.lastAccepted(db); }
  /** The same for a customer who is paying now. They wait for a new rate only when there has never been one. */
  async forPayer(): Promise<CrimfigRate | null> {
    const visit = this.visit(), rate = await this.payment();
    if (rate) return rate;
    await visit;
    return this.payment();
  }
  private async lastAccepted(db: Db = this.db): Promise<CrimfigRate | null> {
    const [row] = await db.select().from(rates).where(and(ofProvider, isNull(rates.refusedReason))).orderBy(desc(rates.fetchedAt)).limit(1);
    return crimfigRate(row, null);
  }
  /** A customer opened their wallet or started a payment. A failed request leaves the last good rate in use. */
  async visit(): Promise<void> {
    try { await this.refresh(RATE_VISIT_AGE_MS); } catch { this.logger.warn('CrimFig rate was not refreshed on a visit'); }
  }
  /** Waits for a new rate only when there is none to use. */
  async forVisitor(): Promise<CrimfigRate | null> {
    const visit = this.visit(), rate = await this.currentOrNull();
    if (rate) return rate;
    await visit;
    return this.currentOrNull();
  }

  /** Asks the provider when the last request is older than `maxAgeMs`. The claim commits first, so many copies and visitors make one paid request. */
  async refresh(maxAgeMs: number): Promise<boolean> {
    const key = process.env.MONIERATE_API_KEY;
    if (!key || !/^[\x21-\x7e]{8,300}$/.test(key)) return false;
    const [last] = await this.db.select().from(checks).where(eq(checks.source, 'monierate'));
    const due = (check: { attemptedAt: Date; outcome: string }) => Date.now() - check.attemptedAt.getTime() >= (check.outcome === 'saved' ? maxAgeMs : RATE_RETRY_MS);
    if (last && !due(last)) return false;
    // Without the official rate the answer could not be checked, so it is not paid for.
    const official = rateMicros((await this.official.getUsdToNgnRate()).rate);
    const claimed = await this.db.insert(checks).values({ source: 'monierate', attemptedAt: sql`clock_timestamp()` as any, outcome: 'started' })
      .onConflictDoUpdate({ target: checks.source, set: { attemptedAt: sql`clock_timestamp()`, outcome: 'started' },
        setWhere: sql`${checks.attemptedAt} <= clock_timestamp() - (case when ${checks.outcome} = 'saved' then ${maxAgeMs}::bigint else ${RATE_RETRY_MS}::bigint end) * interval '1 millisecond'` })
      .returning({ source: checks.source });
    if (!claimed.length) return false;
    try {
      const response = await fetch(PROVIDER_URL, { redirect: 'error', signal: AbortSignal.timeout(5000), headers: { api_key: key, Accept: 'application/json' } });
      if (!response.ok) throw new Error('Rate provider unavailable');
      const raw = await response.json(), quote = providerRate(raw);
      if (!quote) throw new Error('Invalid rate answer');
      const problem = rateProblem(quote, official, await this.lastAcceptedMid(), Date.now());
      await this.db.transaction(async tx => {
        await tx.insert(rates).values({ source: 'monierate', usdToNgn: rateText(quote.mid), buyRate: rateText(buyMicros(quote.mid)), sellRate: rateText(sellMicros(quote.mid)),
          officialRate: rateText(official), providerUpdatedAt: new Date(quote.updatedAt), refusedReason: problem, rawMainResponse: raw, fetchedAt: new Date() });
        await tx.update(checks).set({ outcome: problem ? 'refused' : 'saved' }).where(eq(checks.source, 'monierate'));
      });
      if (problem) this.logger.error(`CrimFig rate refused: ${problem}`);
      return !problem;
    } catch (error) {
      await this.db.update(checks).set({ outcome: 'failed' }).where(eq(checks.source, 'monierate')).catch(() => undefined);
      throw error;
    }
  }
  private async lastAcceptedMid() {
    const [row] = await this.db.select({ mid: rates.usdToNgn }).from(rates).where(and(ofProvider, isNull(rates.refusedReason))).orderBy(desc(rates.fetchedAt)).limit(1);
    return row ? rateMicros(row.mid) : null;
  }

  /** Why money is paused, or null. The worker calls this, so a pause is reported even when nobody visits. */
  async alertIfPaused(): Promise<string | null> {
    const row = await this.newest(this.db);
    if (crimfigRate(row, Date.now())) return null;
    const reason = row?.refusedReason ?? (row ? 'rate_too_old' : 'no_rate');
    await queueSecurityEmail(this.db, { key: `rate-paused:${reason}:${new Date().toISOString().slice(0, 10)}`, kind: 'rate_paused', userId: null, detail: { reason } });
    return reason;
  }

  async adminStatus() {
    const newest = await this.newest(this.db), rate = crimfigRate(newest, Date.now()), last = await this.lastAccepted();
    const [check] = await this.db.select().from(checks).where(eq(checks.source, 'monierate'));
    return { paused: !rate, reason: rate ? null : newest?.refusedReason ?? (newest ? 'rate_too_old' : 'no_rate'),
      buyRate: (rate ?? last)?.buy ?? null, sellRate: rate?.sell ?? null, providerUpdatedAt: newest?.providerUpdatedAt ?? null, lastCheckedAt: check?.attemptedAt ?? null, lastCheck: check?.outcome ?? null,
      // Only a sudden change can be accepted by a person. The other limits have no exception.
      waiting: !rate && newest?.refusedReason === 'sudden_change' ? { rateId: newest.id, buyRate: Number(newest.buyRate), sellRate: Number(newest.sellRate), officialRate: Number(newest.officialRate),
        lastBuyRate: last?.buy ?? null, lastSellRate: last?.sell ?? null } : null };
  }
  /** Adds a new row for the accepted rate. The refused row stays as the record of what was refused. */
  async accept(actorId: string, rateId: string, note: string) {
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
        providerUpdatedAt: newest.providerUpdatedAt, rawMainResponse: newest.rawMainResponse, acceptedBy: actorId, acceptedNote: note, fetchedAt: new Date() }).returning();
      return { rateId: saved.id, buyRate: Number(saved.buyRate), sellRate: Number(saved.sellRate) };
    });
  }
  async history(limit: number) {
    return this.db.select({ id: rates.id, buyRate: rates.buyRate, sellRate: rates.sellRate, fetchedAt: rates.fetchedAt }).from(rates)
      .where(and(ofProvider, isNull(rates.refusedReason))).orderBy(desc(rates.fetchedAt)).limit(limit);
  }
}
