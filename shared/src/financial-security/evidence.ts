import { AuthorityPool, PostgresFinancialAuthority, queueNotice } from './postgres-authority';
import { WithdrawalBinding, withdrawalDigest } from './authorization';
import { FinancialRiskCollector } from './collector';
import { exactProviderTransfer } from './paystack-adapter';
import { FINANCIAL_SECURITY_POLICY as policy } from './policy.config';

export interface EvidenceAdmin { actorId: string; personId: string }
export interface WithdrawalMoneyFacts {
  clearedUsdCents: number; reservedUsdCents: number;
  destinationVerifiedAt: number; lastAccountRecoveryAt: number | null;
  identityMatches: boolean; elevatedRisk: boolean;
}
/** Read-only view of Billing and Auth records, using this service's own credentials. */
export interface EvidenceFactSource {
  platformAdmins(): Promise<EvidenceAdmin[]>;
  money(binding: WithdrawalBinding): Promise<WithdrawalMoneyFacts>;
  nairaPerUsd(): Promise<number>;
  /** Withdrawals whose money is set aside in the wallet, oldest first. */
  openReferences(): Promise<string[]>;
}
export interface ProviderTransferRow { reference?: unknown; amount?: unknown; status?: unknown; recipient?: any }
/** Read-only provider view. It has no operation that can move money. */
export interface EvidenceProvider {
  balanceKobo(): Promise<number>;
  /** Every transfer since the given time, or an error when the full list cannot be read. */
  transfersSince(since: number): Promise<ProviderTransferRow[]>;
  verify(reference: string): Promise<unknown>;
}
export interface EvidenceTick { ready: boolean; assessed: number; settled: number; unmatched: number; reasons: string[] }

interface SharedObservation { observedAt: number; floatUsdCents: number; reconciled: boolean; alerting: boolean; audited: boolean; identity: boolean; frozen: boolean }

/** A claimed transfer may take this long to appear at the provider before it counts as unreconciled. */
const PROVIDER_GRACE_MS = 2 * 60 * 1000;
/** A refused transfer is looked up again after this long before its money goes back. */
const REFUSAL_WAIT_MS = 10 * 60 * 1000;
const REFUSAL_GRACE_MS = 15 * 60 * 1000;
const RECONCILE_WINDOW_MS = 24 * 60 * 60 * 1000;
const LOCK = "SELECT pg_advisory_xact_lock(hashtextextended('financial-authority-global-allocation',0))";

/** Any unavailable source stops the write. Existing evidence then expires within 30 seconds and withdrawals hold. */
export class FinancialEvidenceService {
  private readonly collector: FinancialRiskCollector;
  private current: SharedObservation | null = null;
  constructor(private readonly pool: AuthorityPool, private readonly store: PostgresFinancialAuthority,
    private readonly source: EvidenceFactSource, private readonly provider: EvidenceProvider,
    private readonly environment: 'test' | 'live', private readonly clock: () => number = Date.now) {
    this.collector = new FinancialRiskCollector(pool, { observe: binding => this.observe(binding, this.current!) });
  }
  private async write<T>(work: (query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }>) => Promise<T>): Promise<T> {
    const db = await this.pool.connect();
    try {
      await db.query('BEGIN'); await db.query("SET LOCAL lock_timeout='3s'"); await db.query("SET LOCAL statement_timeout='5s'"); await db.query(LOCK);
      const result = await work((text, values) => db.query(text, values)); await db.query('COMMIT'); return result;
    } catch (error) { await db.query('ROLLBACK'); throw error; } finally { db.release(); }
  }
  private async observe(binding: WithdrawalBinding, shared: SharedObservation) {
    const money = await this.source.money(binding);
    return { digest: withdrawalDigest(binding), observedAt: shared.observedAt,
      clearedUsdCents: money.clearedUsdCents, reservedUsdCents: money.reservedUsdCents,
      providerFloatUsdCents: shared.floatUsdCents, destinationVerifiedAt: money.destinationVerifiedAt,
      lastAccountRecoveryAt: money.lastAccountRecoveryAt, provenanceVerified: money.clearedUsdCents >= binding.amountUsdCents,
      providerReconciled: shared.reconciled, auditHealthy: shared.audited, alertingHealthy: shared.alerting,
      identityHealthy: shared.identity && money.identityMatches, frozen: shared.frozen, elevatedRisk: money.elevatedRisk };
  }
  /** Reviewers are re-read every time, so a removed role or disabled account stops counting within 30 seconds. */
  private async refreshAdmins(admins: EvidenceAdmin[]): Promise<boolean> {
    return this.write(async query => {
      await query('UPDATE financial_authority.platform_admins SET active=false WHERE active=true AND NOT (actor_id=ANY($1::text[]))', [admins.map(a => a.actorId)]);
      for (const admin of admins) await query(`INSERT INTO financial_authority.platform_admins(actor_id,person_id,active,observed_at,valid_until)
        VALUES($1,$2,true,now(),now()+interval '30 seconds') ON CONFLICT(actor_id) DO UPDATE
        SET person_id=EXCLUDED.person_id,active=true,observed_at=EXCLUDED.observed_at,valid_until=EXCLUDED.valid_until`, [admin.actorId, admin.personId]);
      const ready = await query(`SELECT 1 FROM financial_authority.admin_devices d JOIN financial_authority.platform_admins a
        ON a.actor_id=d.actor_id AND a.person_id=d.person_id WHERE d.active AND d.usable_from<=clock_timestamp() AND a.active LIMIT 1`);
      return ready.rows.length > 0;
    });
  }
  /** One warning per payout whose result cannot be confirmed. Its money stays locked. */
  private async reportUnconfirmed(reference: string): Promise<void> {
    await this.write(async query => {
      const seen = await query("SELECT 1 FROM financial_authority.notices WHERE kind='payout_unconfirmed' AND detail->>'reference'=$1 LIMIT 1", [reference]);
      if (!seen.rows.length) await queueNotice({ query } as any, 'payout_unconfirmed', 'system', { reference });
    });
  }
  /** Each finished transfer frees its amount once, from a provider result bound to the exact withdrawal. */
  private async settle(now: number): Promise<{ settled: number; reconciled: boolean }> {
    const open = await this.write(query => query(`SELECT i.binding,i.digest,i.payout,extract(epoch FROM a.allocated_at)*1000 AS allocated_ms,extract(epoch FROM i.refused_at)*1000 AS refused_ms
      FROM financial_authority.allocations a JOIN financial_authority.intents i ON i.reference=a.reference
      WHERE a.outstanding AND a.environment=$1 ORDER BY a.allocated_at LIMIT 100`, [this.environment]));
    let settled = 0, reconciled = open.rows.length < 100;
    for (const row of open.rows) {
      const binding = row.binding as WithdrawalBinding;
      const refusedAt = row.refused_ms === null ? null : Number(row.refused_ms);
      let status: string;
      try {
        if (withdrawalDigest(binding) !== row.digest) throw new Error('Intent evidence mismatch');
        const found = await this.provider.verify(binding.reference) as any;
        if (found?.missing === true && refusedAt !== null) {
          if (now - refusedAt < REFUSAL_WAIT_MS) continue;
          // Paystack refused it, says it does not exist and does not list it. Only then was it never sent.
          if ((await this.provider.transfersSince(Math.floor(Number(row.allocated_ms)) - 60 * 60 * 1000)).some(t => t.reference === binding.reference)) throw new Error('Provider answers disagree');
          status = 'not_sent';
        } else status = exactProviderTransfer(found, binding, row.payout).status;
      } catch {
        if (now - (refusedAt ?? Number(row.allocated_ms)) > (refusedAt === null ? PROVIDER_GRACE_MS : REFUSAL_GRACE_MS)) { reconciled = false; await this.reportUnconfirmed(binding.reference); }
        continue;
      }
      // Paystack never pays a rejected, blocked or abandoned transfer.
      if (['rejected', 'blocked', 'abandoned'].includes(status)) status = 'failed';
      if (!['success', 'failed', 'reversed', 'not_sent'].includes(status)) continue;
      settled += await this.write(async query => {
        const result = await query(`UPDATE financial_authority.allocations SET outstanding=false,outcome=$2,settled_at=now()
          WHERE reference=$1 AND outstanding`, [binding.reference, status]);
        if (result.rowCount === 1) await query('INSERT INTO financial_authority.audit(reference,event) VALUES($1,$2)', [binding.reference, `provider_outcome_${status}`]);
        return result.rowCount ?? 0;
      });
    }
    return { settled, reconciled };
  }
  /** Money leaving Paystack without a matching approved withdrawal raises a RED alert and freezes the environment. */
  private async unmatchedOutflows(now: number): Promise<number> {
    // After an outage, look back to when the checks last ran, so nothing that left meanwhile goes unseen when the stop ends by itself.
    const last = (await this.write(query => query(`SELECT least((SELECT extract(epoch FROM observed_at)*1000 FROM financial_authority.service_heartbeats WHERE service='evidence'),
      (SELECT min((event->>'observedAt')::numeric) FROM financial_authority.incidents WHERE event->>'kind'='protection_outage' AND event->>'environment'=$1 AND state NOT IN ('resolved','false_positive'))) AS at`, [this.environment]))).rows[0]?.at;
    const since = Math.min(now - RECONCILE_WINDOW_MS, last == null ? now : Math.floor(Number(last)) - 60 * 60 * 1000);
    const rows = (await this.provider.transfersSince(since))
      .filter(row => !['failed', 'abandoned', 'rejected', 'blocked'].includes(String(row.status)));
    if (!rows.length) return 0;
    const known = await this.write(query => query(`SELECT i.reference,i.binding,i.payout,a.outcome FROM financial_authority.intents i
      LEFT JOIN financial_authority.allocations a ON a.reference=i.reference WHERE i.reference=ANY($1::text[]) AND i.state<>'pending'`, [rows.map(row => String(row.reference))]));
    const sent = new Map(known.rows.map(row => [row.reference, row]));
    let unmatched = 0;
    for (const row of rows) {
      const ours = sent.get(String(row.reference));
      // Paid after its money went back to the owner is also money out without an approval.
      const paidAfterReturn = row.status === 'success' && ['failed', 'not_sent'].includes(ours?.outcome);
      if (!paidAfterReturn && ours?.binding.environment === this.environment && row.amount === ours.payout?.amountKobo) continue;
      const id = String(row.reference ?? 'missing').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 128) || 'missing';
      const seen = await this.write(query => query('SELECT state FROM financial_authority.incidents WHERE id=$1', [`${this.environment}:provider_reconciler:${id}`]));
      // Two reviewers have already examined and closed this one.
      if (['resolved', 'false_positive'].includes(seen.rows[0]?.state)) continue;
      unmatched++;
      if (!seen.rows.length) await this.store.ingestTrustedEvent({ id, source: 'provider_reconciler', kind: 'unmatched_outflow',
        environment: this.environment, scope: 'paystack', observedAt: now }, now);
    }
    return unmatched;
  }
  async tick(): Promise<EvidenceTick> {
    const observedAt = this.clock();
    const [admins, balanceKobo, rate, open] = await Promise.all([this.source.platformAdmins(), this.provider.balanceKobo(), this.source.nairaPerUsd(), this.source.openReferences()]);
    if (!Number.isSafeInteger(balanceKobo) || balanceKobo < 0 || !Number.isFinite(rate) || rate <= 0) throw new Error('Provider balance evidence unavailable');
    const identity = await this.refreshAdmins(admins);
    const unmatched = await this.unmatchedOutflows(observedAt);
    const settlement = await this.settle(observedAt);
    const state = await this.write(async query => ({
      alerts: (await query("SELECT 1 FROM financial_authority.service_heartbeats WHERE service='alerts' AND observed_at > clock_timestamp()-interval '30 seconds'")).rows.length > 0,
      undelivered: (await query(`SELECT 1 FROM financial_authority.alert_deliveries WHERE environment=$1 AND
        state NOT IN ('provider_accepted','delivery_confirmed','test_disabled') AND submission_due_at < clock_timestamp()-interval '1 minute' LIMIT 1`, [this.environment])).rows.length > 0,
      unaudited: (await query(`SELECT 1 FROM financial_authority.allocations a WHERE a.environment=$1 AND NOT EXISTS(
        SELECT 1 FROM financial_authority.audit x WHERE x.reference=a.reference AND x.event='execution_started') LIMIT 1`, [this.environment])).rows.length > 0,
      frozen: (await query('SELECT 1 FROM financial_authority.holds WHERE active AND scope=ANY($1::text[]) LIMIT 1', [['global', `environment:${this.environment}`]])).rows.length > 0,
      // Already sent or approved ones first, so a long queue of new requests cannot delay them.
      bindings: (await query(`SELECT i.binding FROM financial_authority.intents i WHERE i.reference=ANY($1::text[]) AND i.confirmed_at IS NOT NULL
        AND i.binding->>'environment'=$2 ORDER BY (i.state<>'pending' OR jsonb_array_length(i.reviews)>0) DESC,i.confirmed_at LIMIT 150`,
        [open, this.environment])).rows.map(r => r.binding as WithdrawalBinding),
    }));
    const reasons = [!identity && 'no_reviewer_ready', unmatched > 0 && 'unmatched_outflow', !settlement.reconciled && 'provider_unreconciled',
      (!state.alerts || state.undelivered) && 'alerts_unavailable', state.unaudited && 'audit_incomplete', state.frozen && 'frozen'].filter((r): r is string => !!r);
    this.current = { observedAt, floatUsdCents: Math.ceil(balanceKobo / rate), reconciled: settlement.reconciled && unmatched === 0,
      alerting: state.alerts && !state.undelivered, audited: !state.unaudited, identity, frozen: state.frozen };
    let assessed = 0;
    for (const binding of state.bindings) {
      // One withdrawal with missing facts stays unassessed, which holds it. It cannot block the others.
      try { await this.collector.collect(binding, this.clock()); assessed++; } catch { /* held */ }
    }
    await this.write(async query => {
      await query(`INSERT INTO financial_authority.runtime_readiness(id,ready,policy_version,observed_at,valid_until,evidence_reference)
        VALUES('withdrawal',$1,$2,now(),now()+interval '30 seconds',$3) ON CONFLICT(id) DO UPDATE SET ready=EXCLUDED.ready,
        policy_version=EXCLUDED.policy_version,observed_at=EXCLUDED.observed_at,valid_until=EXCLUDED.valid_until,evidence_reference=EXCLUDED.evidence_reference`,
        [reasons.length === 0, policy.version, reasons.join(',') || 'all_checks_passed']);
      await query(`INSERT INTO financial_authority.service_heartbeats AS h(service,observed_at,healthy_since) VALUES('evidence',now(),now()) ON CONFLICT(service) DO UPDATE
        SET observed_at=EXCLUDED.observed_at,healthy_since=CASE WHEN h.observed_at>now()-interval '1 minute' THEN COALESCE(h.healthy_since,now()) ELSE now() END`);
    });
    return { ready: reasons.length === 0, assessed, settled: settlement.settled, unmatched, reasons };
  }
}
