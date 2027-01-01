import { Inject, Injectable } from '@nestjs/common';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { sql } from 'drizzle-orm';
import * as schema from '@crimfig/database/schema';
import { FINANCIAL_SECURITY_POLICY as policy, SecurityEntry } from '@crimfig/shared';
import { DATABASE_TOKEN } from '../database/database.module';
import { WithdrawalAuthorityClient } from './withdrawal-authority.client';

const PAGE = 30;
const rows = (result: any): any[] => result.rows ?? result;
const at = (column: any) => sql`to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
type Filter = 'all' | 'action' | 'failed';

/** Reads the admin security records of both databases. It never returns a code, a full bank number or a member's own email. */
@Injectable()
export class AdminSecurityService {
  constructor(@Inject(DATABASE_TOKEN) private readonly db: NodePgDatabase<typeof schema>, private readonly authority: WithdrawalAuthorityClient) {}

  /** Admin events for everyone, and only the caller's own approval reminders and computer requests. */
  private events(userId: string) {
    return sql`SELECT e.*,CASE e.kind
        WHEN 'approval_needed' THEN EXISTS(SELECT 1 FROM billing_withdrawal_requests w WHERE w.paystack_transfer_reference=split_part(e.event_key,':',2) AND w.status='pending')
        WHEN 'card_return_needed' THEN EXISTS(SELECT 1 FROM billing_card_returns c WHERE c.id::text=split_part(e.event_key,':',2) AND c.status='waiting')
        WHEN 'rate_approval_needed' THEN EXISTS(SELECT 1 FROM billing_rate_proposals p WHERE p.id::text=split_part(e.event_key,':',2) AND p.status='waiting' AND p.expires_at>clock_timestamp())
        WHEN 'dispute_opened' THEN EXISTS(SELECT 1 FROM billing_withdrawal_holds h WHERE h.dispute_id=split_part(e.event_key,':',2) AND h.lifted_at IS NULL)
        WHEN 'withdrawal_checks_stopped' THEN e.created_at>clock_timestamp()-interval '70 minutes' ELSE false END AS open
      FROM (SELECT min(o.id::text) AS id,o.kind,max(o.created_at) AS created_at,min(o.event_key) AS event_key,(array_agg(o.detail))[1] AS detail,bool_or(o.user_id IS NOT NULL) AS own,
        count(*) FILTER (WHERE o.state='sent')::integer AS sent,count(*) FILTER (WHERE o.state='failed')::integer AS failed,count(*) FILTER (WHERE o.state IN ('queued','sending'))::integer AS waiting
      FROM security_email_outbox o WHERE (o.user_id IS NULL AND (o.kind LIKE 'admin\_%' OR o.kind IN ('withdrawal_checks_stopped','rate_problem','rate_check_failed','rate_set_by_hand','dispute_opened','dispute_closed')))
        OR (o.user_id=${userId}::uuid AND o.kind IN ('rate_approval_needed','card_return_needed','approval_needed','approval_reminder','computer_waiting','computer_refused','computer_expired','computer_failed'))
      GROUP BY o.kind,CASE WHEN o.kind='withdrawal_checks_stopped' THEN (o.created_at AT TIME ZONE 'UTC')::date::text ELSE o.id::text END) e`;
  }
  private async names(ids: (string | null | undefined)[]): Promise<Map<string, string>> {
    const known = [...new Set(ids.filter((id): id is string => /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id ?? '')))];
    if (!known.length) return new Map();
    return new Map(rows(await this.db.execute(sql`SELECT u.id,COALESCE(NULLIF(TRIM(p.full_name),''),NULLIF(TRIM(p.display_name),''),u.email) AS name FROM users u
      LEFT JOIN individual_profiles p ON p.user_id=u.id WHERE u.id IN (${sql.join(known.map(id => sql`${id}::uuid`), sql`,`)})`)).map(r => [r.id, r.name]));
  }
  private async readAt(userId: string): Promise<string | null> {
    return rows(await this.db.execute(sql`SELECT ${at(sql`read_at`)} AS read_at FROM admin_security_reads WHERE user_id=${userId}::uuid`))[0]?.read_at ?? null;
  }

  async status(userId: string) {
    const since = await this.readAt(userId);
    const [local] = rows(await this.db.execute(sql`SELECT count(*)::integer AS fresh FROM (${this.events(userId)}) e WHERE created_at>COALESCE(${since}::timestamptz,clock_timestamp()-interval '30 days')`));
    let gateway: Awaited<ReturnType<WithdrawalAuthorityClient['securityStatus']>> | null = null;
    // The screen says plainly that the status could not be loaded. It never shows "all clear" instead.
    try { gateway = await this.authority.securityStatus(userId, since); } catch { /* available: false */ }
    const setup = await this.setup(userId, gateway?.approvers ?? null);
    if (!gateway) return { available: false as const, urgent: 0, newCount: local.fresh as number, stops: [], problems: [], unconfirmedPayouts: 0, lowBalanceSince: null, checks: null, you: { actorId: userId, personId: null, keyIds: [], canReview: false }, setup };
    const people = await this.names([...gateway.stops.flatMap(s => [s.seenBy, s.stoppedBy, ...(s.lift?.people ?? [])]), ...gateway.problems.flatMap(p => [p.seenBy, ...(p.close?.people ?? [])])]);
    const person = (id: string | null) => id ? { you: id === userId, name: people.get(id) ?? 'An administrator' } : null;
    const request = (r: { requestId: string; expiresAt: string; people: string[] } | null) => r && { requestId: r.requestId, expiresAt: r.expiresAt, people: r.people.map(id => person(id)!) };
    return { available: true as const, urgent: gateway.stops.length + gateway.problems.length + (gateway.unconfirmedPayouts ? 1 : 0) + (gateway.lowBalanceSince ? 1 : 0),
      newCount: (local.fresh as number) + gateway.newCount, unconfirmedPayouts: gateway.unconfirmedPayouts, lowBalanceSince: gateway.lowBalanceSince, checks: gateway.checks,
      stops: gateway.stops.map(s => ({ ...s, seenBy: person(s.seenBy), stoppedBy: person(s.stoppedBy), lift: request(s.lift) })),
      problems: gateway.problems.map(p => ({ ...p, seenBy: person(p.seenBy), close: request(p.close) })),
      you: { actorId: userId, personId: gateway.personId, keyIds: gateway.keyIds, canReview: gateway.canReview }, setup };
  }
  /** Each approver's steps, plus the caller's own, so everyone can see what is still missing. */
  private async setup(userId: string, computers: { actorId: string; usableFrom: string }[] | null) {
    const wait = sql`${policy.recoveryCooldownMs}::bigint*interval '1 millisecond'`;
    const people = rows(await this.db.execute(sql`SELECT u.id,COALESCE(NULLIF(TRIM(p.full_name),''),NULLIF(TRIM(p.display_name),''),u.email) AS name,g.user_id IS NOT NULL AS permission,
        u.mfa_enabled AND d.confirmed_at IS NOT NULL AS two_step,${at(sql`GREATEST(g.valid_from+${wait},d.confirmed_at+${wait},i.recovery_cleared_at)`)} AS account_ready,i.active IS NOT FALSE AS identity_ok
      FROM users u LEFT JOIN individual_profiles p ON p.user_id=u.id LEFT JOIN auth_financial_identities i ON i.user_id=u.id
      LEFT JOIN LATERAL (SELECT user_id,valid_from FROM platform_user_role_grants g WHERE g.user_id=u.id AND g.role_key='super_admin' AND g.scope='auth_finance' AND g.state='active'
        AND g.valid_from<=clock_timestamp() AND (g.expires_at IS NULL OR g.expires_at>clock_timestamp()) LIMIT 1) g ON true
      LEFT JOIN LATERAL (SELECT max(confirmed_at) AS confirmed_at FROM mfa_devices m WHERE m.user_id=u.id AND m.type='TOTP' AND m.is_verified AND m.revoked_at IS NULL) d ON true
      WHERE u.status='ACTIVE' AND (u.id=${userId}::uuid OR g.user_id IS NOT NULL) ORDER BY name LIMIT 50`));
    return people.map(r => {
      const computer = computers?.find(c => c.actorId === r.id)?.usableFrom ?? null;
      const complete = r.permission && r.two_step && r.identity_ok && computer && r.account_ready;
      return { you: r.id === userId, name: r.name as string, permission: r.permission as boolean, twoStep: r.two_step as boolean, onHold: !r.identity_ok,
        // Null means the withdrawal database could not be read, which is not the same as "no computer".
        computer: computers ? !!computer : null, readyAt: complete ? [r.account_ready as string, computer!].sort().pop()! : null };
    });
  }

  async notifications(userId: string, filter: Filter, before: string | null) {
    const local = rows(await this.db.execute(sql`SELECT *,${at(sql`created_at`)} AS at FROM (${this.events(userId)}) e WHERE (${before}::timestamptz IS NULL OR created_at<${before}::timestamptz)
      AND (${filter}='all' OR (${filter}='action' AND open) OR (${filter}='failed' AND failed>0)) ORDER BY created_at DESC LIMIT ${PAGE + 1}`));
    let remote: { entries: SecurityEntry[]; more: boolean } | null = null;
    try { remote = await this.authority.securityHistory({ before, filter, limit: PAGE }); } catch { /* Reported as incomplete. */ }
    const mine = local.map(r => ({ id: r.id as string, kind: r.kind as string, at: r.at as string, severity: ['withdrawal_checks_stopped', 'rate_problem', 'rate_check_failed', 'rate_set_by_hand', 'rate_approval_needed', 'dispute_opened', 'admin_password_changed', 'admin_access_given'].includes(r.kind) ? 'important' : 'info',
      actorId: null, detail: this.plain(r.detail), open: r.open === true, people: r.own ? [userId] : [], securityAddresses: r.own ? 0 : policy.recipients.length, sent: r.sent, failed: r.failed, waiting: r.waiting }));
    const all = [...mine, ...(remote?.entries ?? [])].sort((a, b) => a.at < b.at ? 1 : -1), page = all.slice(0, PAGE);
    const names = await this.names(page.flatMap(e => [e.actorId, ...e.people]));
    return { complete: remote !== null, next: page.length && (all.length > PAGE || local.length > PAGE || remote?.more) ? page[page.length - 1].at : null, readAt: await this.readAt(userId),
      entries: page.map(({ actorId, people, ...entry }) => ({ ...entry, actor: actorId ? { you: actorId === userId, name: names.get(actorId) ?? 'An administrator' } : null,
        emailed: people.map(id => id === userId ? 'You' : names.get(id) ?? 'An administrator') })) };
  }
  /** Only the facts the screen shows. */
  private plain(detail: any) {
    const out: Record<string, string | number> = {};
    for (const key of ['amountUsdCents', 'count', 'held'] as const) if (Number.isSafeInteger(detail?.[key])) out[key] = detail[key];
    for (const key of ['rate', 'previousRate'] as const) if (Number.isFinite(detail?.[key])) out[key] = detail[key];
    if (['ads', 'auth', 'billing', 'auth_finance'].includes(detail?.scope)) out.scope = detail.scope;
    for (const [key, most] of [['reason', 60], ['reference', 200], ['resolution', 60], ['access', 120], ['role', 80], ['failedAt', 40], ['stack', 4000]] as const) if (typeof detail?.[key] === 'string') out[key] = detail[key].slice(0, most);
    return out;
  }
  /** The marker only moves forward and never past now. */
  async markRead(userId: string, upTo: string) {
    await this.db.execute(sql`INSERT INTO admin_security_reads(user_id,read_at) VALUES(${userId}::uuid,LEAST(${upTo}::timestamptz,clock_timestamp()))
      ON CONFLICT(user_id) DO UPDATE SET read_at=GREATEST(admin_security_reads.read_at,EXCLUDED.read_at)`);
  }
}
