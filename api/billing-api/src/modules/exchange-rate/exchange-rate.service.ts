import { Injectable, Inject, Logger, ServiceUnavailableException } from '@nestjs/common';
import { DATABASE_TOKEN } from '../database/database.module';
import { billingExchangeRates } from '@crimfig/database/schema';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '@crimfig/database/schema';
import { desc, eq, sql } from 'drizzle-orm';

/** Provider updates daily; never extend freshness by reading or re-saving an old quote. */
export const FX_REFRESH_INTERVAL_MINUTES = 24 * 60;
/** The scheduled refresh saves a new rate once the last one is this old. */
export const FX_SCHEDULED_REFRESH_MS = 60 * 60_000;
/** An answer this many times above or below the last good rate is a mistake, not a market move. */
export const FX_MAX_CHANGE = 1.5;
export interface FxRateResult {
  rate: number;
  rateId: string;
  source: 'exchangerate_api';
  fetchedAt: Date;
  providerUpdatedAt: Date;
}
/** The official rate. It prices nothing: PLAN-0200 only uses it to check the CrimFig rate. */
@Injectable()
export class ExchangeRateService {
  private readonly logger = new Logger(ExchangeRateService.name);
  private flight: Promise<FxRateResult> | null = null;
  constructor(@Inject(DATABASE_TOKEN) private readonly db: NodePgDatabase<typeof schema>) {}

  private fresh(time: number) {
    const age = Date.now() - time;
    return Number.isFinite(age) && age >= 0 && age < FX_REFRESH_INTERVAL_MINUTES * 60_000;
  }
  private providerQuote(raw: any, keyed: boolean) {
    const rate = keyed ? raw?.conversion_rates?.NGN : raw?.rates?.NGN;
    const updated = raw?.time_last_update_unix;
    if (raw?.result !== 'success' || raw?.base_code !== 'USD' || !Number.isFinite(rate) || rate <= 0 ||
        rate >= 1_000_000_000_000 || !Number.isSafeInteger(updated) || !this.fresh(updated * 1000)) return null;
    const rounded = Number(rate.toFixed(6));
    return rounded > 0 ? { rate: rounded, providerUpdatedAt: new Date(updated * 1000) } : null;
  }
  private storedQuote(row: any): FxRateResult | null {
    if (!row?.id || row.source !== 'exchangerate_api' || !this.fresh(new Date(row.fetchedAt).getTime())) return null;
    const proof = this.providerQuote(row.rawMainResponse, false) ?? this.providerQuote(row.rawFallbackResponse, true);
    if (!proof || Number(row.usdToNgn) !== proof.rate) return null;
    return { ...proof, rateId: row.id, source: 'exchangerate_api', fetchedAt: new Date(row.fetchedAt) };
  }
  async getUsdToNgnRate(): Promise<FxRateResult> {
    if (this.flight) return this.flight;
    const flight = Promise.resolve().then(() => this.loadRate());
    this.flight = flight;
    try { return await flight; } finally { if (this.flight === flight) this.flight = null; }
  }
  private async loadRate(): Promise<FxRateResult> {
    let last: any;
    try {
      last = await this.latestRow(this.db);
      const quote = this.storedQuote(last);
      if (quote) return quote;
    } catch {
      // Without the last rate, a new one cannot be compared with it, so none is saved.
      this.logger.warn('FX snapshot read unavailable');
      throw new ServiceUnavailableException('A fresh persisted FX quote is unavailable. No fallback rate was substituted.');
    }
    return this.fetchAndSave(this.db, last);
  }
  /**
   * Saves a new rate when the last good one is an hour old. The lock lets one copy of the service refresh at a time;
   * the others find the new rate and do nothing. A failure saves nothing, so the last rate keeps its real age.
   */
  async refreshIfDue(): Promise<FxRateResult | null> {
    return this.db.transaction(async tx => {
      await tx.execute(sql`set local statement_timeout = '5s'`);
      // Longer than both provider timeouts together. It frees the lock if this process is lost.
      await tx.execute(sql`set local idle_in_transaction_session_timeout = '60s'`);
      const { rows } = await tx.execute(sql`select pg_try_advisory_xact_lock(hashtextextended('billing-exchange-rate-refresh', 0)) as locked`);
      if (!rows[0]?.locked) return null;
      const last = await this.latestRow(tx);
      const current = this.storedQuote(last);
      if (current && Date.now() - current.fetchedAt.getTime() < FX_SCHEDULED_REFRESH_MS) return null;
      return this.fetchAndSave(tx, last);
    });
  }
  private async latestRow(db: Pick<NodePgDatabase<typeof schema>, 'select'>) {
    const [row] = await db.select().from(billingExchangeRates).where(eq(billingExchangeRates.source, 'exchangerate_api')).orderBy(desc(billingExchangeRates.fetchedAt)).limit(1);
    return row;
  }
  private believable(rate: number, last: any) {
    const previous = last?.source === 'exchangerate_api' ? Number(last.usdToNgn) : NaN;
    if (!Number.isFinite(previous) || previous <= 0) return true;
    return rate <= previous * FX_MAX_CHANGE && rate >= previous / FX_MAX_CHANGE;
  }
  private async fetchAndSave(db: Pick<NodePgDatabase<typeof schema>, 'insert'>, last: any): Promise<FxRateResult> {
    const key = process.env.EXCHANGE_RATE_API_KEY;
    const providers = [{ url: 'https://open.er-api.com/v6/latest/USD', keyed: false }];
    // No embedded/default credential. Never log a provider URL containing a key.
    if (key && /^[a-zA-Z0-9_-]{1,200}$/.test(key)) providers.push({ url: `https://v6.exchangerate-api.com/v6/${key}/latest/USD`, keyed: true });
    for (const provider of providers) {
      try {
        const response = await fetch(provider.url, { redirect: 'error', signal: AbortSignal.timeout(6000) });
        if (!response.ok) throw new Error('FX provider unavailable');
        const raw = await response.json();
        const proof = this.providerQuote(raw, provider.keyed);
        if (!proof) throw new Error('Invalid or stale FX response');
        if (!this.believable(proof.rate, last)) {
          this.logger.error(`FX provider rate ${proof.rate} refused: too far from the last good rate ${last.usdToNgn}`);
          continue;
        }
        const [saved] = await db.insert(billingExchangeRates).values({
          usdToNgn: proof.rate.toFixed(6), source: 'exchangerate_api',
          rawMainResponse: provider.keyed ? null : raw, rawFallbackResponse: provider.keyed ? raw : null,
          fetchedAt: new Date(),
        }).returning();
        const quote = this.storedQuote(saved);
        if (!quote) throw new Error('FX snapshot persistence unconfirmed');
        return quote;
      } catch { this.logger.warn('FX provider quote or persistence unavailable'); }
    }
    throw new ServiceUnavailableException('A fresh persisted FX quote is unavailable. No fallback rate was substituted.');
  }
}
