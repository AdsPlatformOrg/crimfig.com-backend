import { FinancialAlertWorker, UrgentEmailTransport } from './alerts';
import { FINANCIAL_SECURITY_POLICY as policy } from './policy.config';
import { AuthorityPool, PostgresFinancialAuthority } from './postgres-authority';

/** The evidence process checks every 10 seconds. This long without one is an outage, not a slow check. */
const EVIDENCE_OUTAGE_MS = 2 * 60 * 1000;

export class FinancialAlertMonitor {
  private readonly worker: FinancialAlertWorker;
  constructor(private readonly pool: AuthorityPool, private readonly store: PostgresFinancialAuthority, transport: UrgentEmailTransport,
    private readonly environment: 'test' | 'live', private readonly clock: () => number = Date.now, private readonly released: () => boolean =
      () => policy.executionEnabled && policy.releasedEnvironments.includes(environment)) {
    this.worker = new FinancialAlertWorker(store, transport, clock);
  }
  private async query(text: string, values: unknown[] = []) { const db = await this.pool.connect(); try { return await db.query(text, values); } finally { db.release(); } }
  async tick(): Promise<void> {
    const now = this.clock();
    if (this.released()) {
      const seen = (await this.query("SELECT extract(epoch FROM observed_at)*1000 AS at FROM financial_authority.service_heartbeats WHERE service='evidence'")).rows[0];
      // One incident per outage: its id is the last time evidence was healthy.
      if (seen && now - Number(seen.at) > EVIDENCE_OUTAGE_MS) await this.store.ingestTrustedEvent({ id: `evidence-${Math.floor(Number(seen.at))}`,
        source: 'independent_watchdog', kind: 'protection_outage', environment: this.environment, scope: 'evidence', observedAt: Math.floor(Number(seen.at)) }, now);
    }
    await this.store.closeRecoveredOutages(this.environment);
    await this.store.escalateUnacknowledged(now);
    await this.worker.tick();
    // Written last, so a failed delivery pass never looks healthy.
    await this.query("INSERT INTO financial_authority.service_heartbeats(service,observed_at) VALUES('alerts',clock_timestamp()) ON CONFLICT(service) DO UPDATE SET observed_at=EXCLUDED.observed_at");
  }
}
