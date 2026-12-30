import { FINANCIAL_SECURITY_POLICY as policy } from './policy.config';
import type { AuthorityConnection } from './postgres-authority';

type Db = Pick<AuthorityConnection, 'query'>;
export interface SecurityHistoryInput { before?: string | null; limit: number; filter: 'all' | 'action' | 'failed' }
/** One line in the Security log. `people` are account IDs; Billing turns them into names. */
export interface SecurityEntry {
  id: string; kind: string; at: string; severity: 'urgent' | 'important' | 'info'; actorId: string | null; detail: Record<string, unknown>;
  open: boolean; people: string[]; securityAddresses: number; sent: number; failed: number; waiting: number;
}
export interface SecurityStop {
  scope: string; since: string; cause: 'admin' | 'protection_outage' | 'unmatched_outflow' | 'authorization_bypass'; causeOpen: boolean;
  incidentId: string | null; seenBy: string | null; stoppedBy: string | null; lift: { requestId: string; expiresAt: string; people: string[] } | null;
}
export interface SecurityProblem { id: string; kind: string; since: string; seenBy: string | null; close: { requestId: string; expiresAt: string; people: string[] } | null }
export interface SecurityStatus {
  stops: SecurityStop[]; problems: SecurityProblem[]; unconfirmedPayouts: number; lowBalanceSince: string | null;
  checks: { seenAt: string | null; ready: boolean; reasons: string[] }; newCount: number;
  /** Which accounts have a registered computer, and from when it works. Never its key. */
  approvers: { actorId: string; usableFrom: string }[];
}
/** Text with microseconds, so a page never skips or repeats an entry. */
const at = (column: string) => `to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const OPEN = "state NOT IN ('resolved','false_positive')";
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
/** Low only until something is sent again. */
const LOW_BALANCE = `n.kind='paystack_balance_low' AND n.created_at>clock_timestamp()-interval '24 hours' AND NOT EXISTS(
  SELECT 1 FROM financial_authority.audit x WHERE x.event='execution_started' AND x.created_at>n.created_at)`;
const UNCONFIRMED = `n.kind='payout_unconfirmed' AND EXISTS(SELECT 1 FROM financial_authority.allocations a WHERE a.reference=n.detail->>'reference' AND a.outstanding)`;
/** Emails about one event are one entry with a count, however many reminders were sent. */
const ENTRIES = `SELECT i.id,i.event->>'kind' AS kind,i.created_at,CASE WHEN i.severity='RED' THEN 'urgent' ELSE 'important' END AS severity,NULL::text AS actor_id,'{}'::jsonb AS detail,
   (i.${OPEN}) AS open,'{}'::text[] AS people,count(DISTINCT d.recipient)::integer AS security_addresses,
   count(*) FILTER (WHERE d.state IN ('provider_accepted','delivery_confirmed'))::integer AS sent,
   count(*) FILTER (WHERE d.state='failed' OR (d.state='unknown' AND d.attempts>=5))::integer AS failed,
   count(*) FILTER (WHERE d.state IN ('queued','attempting') OR (d.state='unknown' AND d.attempts<5))::integer AS waiting
  FROM financial_authority.incidents i LEFT JOIN financial_authority.alert_deliveries d ON d.incident_id=i.id GROUP BY i.id
 UNION ALL
 SELECT min(n.id::text),n.kind,n.created_at,CASE WHEN n.kind IN ('paystack_balance_low','payout_unconfirmed','withdrawals_lift_requested','withdrawals_frozen') THEN 'important' ELSE 'info' END,
   min(COALESCE(n.detail->>'requestedBy',n.actor_id)),n.detail,
   bool_or((${LOW_BALANCE}) OR (${UNCONFIRMED}) OR (n.kind='withdrawals_lift_requested' AND EXISTS(SELECT 1 FROM financial_authority.pending_admin_actions p
     WHERE p.request_id::text=n.detail->>'requestId' AND p.expires_at>clock_timestamp()))),
   COALESCE(array_agg(n.actor_id) FILTER (WHERE n.audience='actor'),'{}'),max(CASE WHEN n.audience='security' THEN $1::integer ELSE 0 END),
   count(*) FILTER (WHERE n.state='sent')::integer,count(*) FILTER (WHERE n.state='failed')::integer,count(*) FILTER (WHERE n.state IN ('queued','sending'))::integer
  FROM financial_authority.notices n GROUP BY n.kind,n.created_at,n.detail`;

export async function securityHistory(db: Db, input: SecurityHistoryInput): Promise<{ entries: SecurityEntry[]; more: boolean }> {
  if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 100 || !['all', 'action', 'failed'].includes(input.filter)
    || (input.before != null && !STAMP.test(input.before))) throw new Error('Invalid history request');
  const { rows } = await db.query(`SELECT *,${at('created_at')} AS at FROM (${ENTRIES}) e WHERE ($2::timestamptz IS NULL OR created_at<$2::timestamptz)
    AND ($3='all' OR ($3='action' AND open) OR ($3='failed' AND failed>0)) ORDER BY created_at DESC LIMIT $4`, [policy.recipients.length, input.before ?? null, input.filter, input.limit + 1]);
  return { more: rows.length > input.limit, entries: rows.slice(0, input.limit).map(r => ({ id: r.id, kind: r.kind, at: r.at, severity: r.severity, actorId: r.actor_id === 'system' ? null : r.actor_id,
    // Only plain facts the screen uses. Never a proof, key or reference.
    detail: { ...(Number.isSafeInteger(r.detail?.count) ? { count: r.detail.count, totalUsdCents: r.detail.totalUsdCents } : {}) },
    open: r.open === true, people: r.people, securityAddresses: r.security_addresses, sent: r.sent, failed: r.failed, waiting: r.waiting })) };
}
export async function securityStatus(db: Db, userId: string, since: string | null): Promise<SecurityStatus> {
  if (typeof userId !== 'string' || (since !== null && !STAMP.test(since))) throw new Error('Invalid status request');
  const beat = (await db.query(`SELECT ${at('observed_at')} AS seen,observed_at>clock_timestamp()-interval '30 seconds' AS fresh FROM financial_authority.service_heartbeats WHERE service='evidence'`)).rows[0];
  const readiness = (await db.query("SELECT ready AND valid_until>clock_timestamp() AS ready,evidence_reference FROM financial_authority.runtime_readiness WHERE id='withdrawal'")).rows[0];
  const holds = (await db.query(`SELECT h.scope,h.reason,${at('h.created_at')} AS since,i.id AS incident_id,i.event->>'kind' AS kind,i.acknowledged_by,r.proofs->0->>'actorId' AS stopped_by
    FROM financial_authority.holds h LEFT JOIN financial_authority.incidents i ON i.id=h.reason LEFT JOIN financial_authority.admin_action_receipts r ON r.request_id::text=h.reason
    WHERE h.active ORDER BY h.created_at DESC LIMIT 50`)).rows;
  const incidents = (await db.query(`SELECT id,event->>'kind' AS kind,event->>'environment' AS environment,${at('created_at')} AS since,acknowledged_by FROM financial_authority.incidents WHERE ${OPEN} ORDER BY created_at DESC LIMIT 50`)).rows;
  const pending = (await db.query(`SELECT request_id,action,resource,${at('min(expires_at)')} AS expires_at,array_agg(proof->>'actorId') AS people
    FROM financial_authority.pending_admin_actions WHERE expires_at>clock_timestamp() AND action IN ('unfreeze','resolve') GROUP BY request_id,action,resource`)).rows;
  const asked = (action: string, resource: string) => {
    const row = pending.find(p => p.action === action && p.resource === resource);
    return row ? { requestId: row.request_id as string, expiresAt: row.expires_at as string, people: row.people as string[] } : null;
  };
  const counts = (await db.query(`SELECT (SELECT count(DISTINCT n.detail->>'reference')::integer FROM financial_authority.notices n WHERE ${UNCONFIRMED}) AS unconfirmed,
    (SELECT ${at('max(n.created_at)')} FROM financial_authority.notices n WHERE ${LOW_BALANCE}) AS low_balance,
    (SELECT count(*)::integer FROM (${ENTRIES}) e WHERE created_at>COALESCE($2::timestamptz,clock_timestamp()-interval '30 days')) AS fresh`, [policy.recipients.length, since])).rows[0];
  const devices = (await db.query(`SELECT actor_id,${at('min(usable_from)')} AS usable_from FROM financial_authority.admin_devices WHERE active GROUP BY actor_id`)).rows;
  return {
    approvers: devices.map(d => ({ actorId: d.actor_id, usableFrom: d.usable_from })),
    stops: holds.map(h => ({ scope: h.scope, since: h.since, cause: h.kind ?? 'admin', causeOpen: h.kind === 'protection_outage' && !beat?.fresh, incidentId: h.incident_id,
      seenBy: h.acknowledged_by, stoppedBy: h.stopped_by ?? null, lift: asked('unfreeze', h.scope) })),
    // A problem behind an active stop is closed by lifting that stop.
    problems: incidents.filter(i => !holds.some(h => h.scope === `environment:${i.environment}`)).map(i => ({ id: i.id, kind: i.kind, since: i.since, seenBy: i.acknowledged_by, close: asked('resolve', i.id) })),
    unconfirmedPayouts: counts.unconfirmed, lowBalanceSince: counts.low_balance, newCount: counts.fresh,
    checks: { seenAt: beat?.seen ?? null, ready: readiness?.ready === true, reasons: readiness && readiness.evidence_reference !== 'all_checks_passed' ? String(readiness.evidence_reference).split(',') : [] },
  };
}
