import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { sql } from 'drizzle-orm';
import { queueSecurityEmail, readPlatformAccounts } from '@crimfig/database/schema';
import { config } from '../../config/config';
import { FINANCIAL_SECURITY_POLICY } from '@crimfig/shared';
import { AuthStaffGrants } from '../../security/auth-staff-grants';
import { MfaService } from '../mfa/mfa.service';
import { SUPPORT_ROLES } from '../support/support-policy';
import { DELETED_EMAIL_DOMAIN } from './deletion-auth-steps';
import { readBlockers, readPreview } from './deletion-checks';
import { closeAccount } from './deletion-close';
import { DELETION_POLICY as policy, FINISHED_STATES, OPEN_STATES, OWNER_LINK_PURPOSE } from './deletion-policy';

const rows = (r: any): any[] => r.rows ?? r;
const iso = (value: unknown) => (value ? new Date(value as string).toISOString() : null);
const list = (states: readonly string[]) => sql.join(states.map(state => sql`${state}`), sql`,`);
const NAME = sql`COALESCE(NULLIF(TRIM(p.full_name),''),NULLIF(TRIM(p.display_name),''))`;
export interface StaffRequest { userId?: string; email?: string; source: 'ticket' | 'email'; ticketId?: string; receivedAt: string }

/** PLAN-0173. One case for each account: asked for, reviewed by one admin, confirmed by another. */
@Injectable()
export class AccountDeletionService {
  private readonly logger = new Logger(AccountDeletionService.name);
  private readonly jwt = new JwtService({});
  constructor(@Inject('DATABASE') private readonly db: any, private readonly mfa: MfaService, private readonly grants: AuthStaffGrants) {}

  private async transaction<T>(work: (tx: any) => Promise<T>): Promise<T> {
    return this.db.transaction(async (tx: any) => {
      await tx.execute(sql`SET LOCAL lock_timeout='3s'`);
      await tx.execute(sql`SET LOCAL statement_timeout='8s'`);
      return work(tx);
    });
  }
  /** One change at a time for each account, so two requests can never make two cases. */
  private async lock(tx: any, userId: string) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`account-deletion:${userId}`},0))`);
  }
  private async openCase(tx: any, userId: string) {
    return rows(await tx.execute(sql`SELECT * FROM account_deletion_cases WHERE user_id=${userId}::uuid AND state IN (${list(OPEN_STATES)}) FOR UPDATE`))[0];
  }
  private async staff(tx: any, actor: string): Promise<{ admin: boolean }> {
    const roles = await this.grants.rolesFor(actor, tx);
    if (!roles.some(role => (SUPPORT_ROLES as readonly string[]).includes(role))) throw new ForbiddenException('Platform Support authorization required');
    return { admin: roles.includes('super_admin') };
  }
  private async admin(tx: any, actor: string) {
    if (!(await this.staff(tx, actor)).admin) throw new ForbiddenException('Platform Admin required');
  }
  /** One person with two accounts must not decide twice, or decide about themself. */
  private async differentPeople(tx: any, actor: string, others: string[]) {
    const ids = [actor, ...others];
    const people = rows(await tx.execute(sql`SELECT user_id,person_id FROM auth_financial_identities WHERE user_id IN (${sql.join(ids.map(id => sql`${id}::uuid`), sql`,`)})`));
    const person = (id: string) => people.find(row => row.user_id === id)?.person_id ?? `account:${id}`;
    if (others.some(other => other === actor || person(other) === person(actor))) throw new ForbiddenException('A different person must decide this');
  }

  // ── The account owner ─────────────────────────────────────────────────────

  async mine(userId: string) {
    return this.transaction(async tx => {
      const [row] = rows(await tx.execute(sql`SELECT * FROM account_deletion_cases WHERE user_id=${userId}::uuid ORDER BY (state IN (${list(OPEN_STATES)})) DESC,created_at DESC LIMIT 1`));
      return { request: row ? this.ownerView(row) : null, blockers: await readBlockers(tx, userId, Boolean(row?.small_balance_agreed && !row.finished_at)) };
    });
  }
  private ownerView(row: any) {
    return { id: row.id, state: row.state, receivedAt: iso(row.received_at), dueAt: iso(row.due_at), smallBalanceAgreed: row.small_balance_agreed,
      finishedAt: iso(row.finished_at), reason: row.state === 'refused' ? row.reason : null };
  }
  /** Asking again joins the open case and keeps its first date. */
  async ask(userId: string, password: string, smallBalanceAgreed: boolean) {
    const saved = await this.mfa.confirmPassword(userId, password, async tx => {
      await this.lock(tx, userId);
      const open = await this.openCase(tx, userId);
      if (open?.state === 'deleting') throw new ConflictException('This account is already closing.');
      let row = open;
      if (!open) [row] = rows(await tx.execute(sql`INSERT INTO account_deletion_cases(user_id,source,state,ownership,owner_confirmed_at,small_balance_agreed,received_at,due_at)
        SELECT ${userId}::uuid,'profile','to_review','password',n.at,${smallBalanceAgreed},n.at,n.at+${policy.dueMs}::bigint*interval '1 millisecond' FROM (SELECT clock_timestamp() AS at) n RETURNING *`));
      else [row] = rows(await tx.execute(sql`UPDATE account_deletion_cases SET state=CASE WHEN state='waiting_for_owner' THEN 'to_review' ELSE state END,
        ownership=COALESCE(ownership,'password'),owner_confirmed_at=COALESCE(owner_confirmed_at,clock_timestamp()),small_balance_agreed=small_balance_agreed OR ${smallBalanceAgreed},updated_at=clock_timestamp()
        WHERE id=${open.id}::uuid RETURNING *`));
      await this.tellReceived(tx, row);
      return { row };
    });
    this.logger.log(`ACCOUNT_DELETION_ASKED ${saved.row.id}`);
    return this.ownerView(saved.row);
  }
  private async tellReceived(tx: any, row: any) {
    await queueSecurityEmail(tx, { key: `deletion-received:${row.id}`, kind: 'deletion_received', userId: row.user_id, detail: { dueAt: iso(row.due_at)! } });
  }
  async cancel(userId: string) {
    return this.transaction(async tx => {
      await this.lock(tx, userId);
      const open = await this.openCase(tx, userId);
      if (!open) throw new NotFoundException('There is no open request.');
      if (open.state === 'deleting') throw new ConflictException('This account is already closing, so the request cannot be cancelled.');
      const [row] = rows(await tx.execute(sql`UPDATE account_deletion_cases SET state='cancelled',finished_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=${open.id}::uuid RETURNING *`));
      return this.ownerView(row);
    });
  }
  /** The emailed link proves the address. The page asks first, so a mail scanner that opens it changes nothing. */
  async confirmOwner(token: string, smallBalanceAgreed: boolean) {
    let claims: { sub: string; email: string; caseId: string; purpose: string };
    try {
      claims = this.jwt.verify(token, { secret: config.JWT.ACCESS_SECRET });
      if (claims.purpose !== OWNER_LINK_PURPOSE) throw new Error('Wrong purpose');
    } catch { throw new BadRequestException({ statusCode: 400, code: 'LINK_NOT_VALID', message: 'This link is not valid or has expired. Contact support for a new one.' }); }
    return this.transaction(async tx => {
      await this.lock(tx, claims.sub);
      const [found] = rows(await tx.execute(sql`SELECT c.state,u.email,u.status FROM account_deletion_cases c JOIN users u ON u.id=c.user_id WHERE c.id=${claims.caseId}::uuid AND c.user_id=${claims.sub}::uuid FOR UPDATE OF c`));
      if (!found || found.email !== claims.email || found.status === 'DELETED' || (FINISHED_STATES as readonly string[]).includes(found.state))
        throw new BadRequestException({ statusCode: 400, code: 'LINK_NOT_VALID', message: 'This request is closed. Contact support if you still want your account deleted.' });
      if (found.state === 'waiting_for_owner') {
        const [row] = rows(await tx.execute(sql`UPDATE account_deletion_cases SET state='to_review',ownership='email_link',owner_confirmed_at=clock_timestamp(),
          small_balance_agreed=small_balance_agreed OR ${smallBalanceAgreed},updated_at=clock_timestamp() WHERE id=${claims.caseId}::uuid RETURNING *`));
        await this.tellReceived(tx, row);
      }
      return { confirmed: true };
    });
  }

  // ── Support staff ─────────────────────────────────────────────────────────

  async add(actor: string, input: StaffRequest) {
    const received = Date.parse(input.receivedAt), now = Date.now();
    if (!Number.isFinite(received) || received > now + 60_000 || received < now - policy.oldestReceivedMs) throw new BadRequestException('Enter the day the request arrived. It can be up to 60 days ago.');
    if (!input.userId && !input.ticketId && !input.email?.trim()) throw new BadRequestException('Enter the account email address.');
    return this.transaction(async tx => {
      await this.staff(tx, actor);
      const [user] = rows(await tx.execute(input.userId ? sql`SELECT id,status FROM users WHERE id=${input.userId}::uuid`
        : input.email?.trim() ? sql`SELECT id,status FROM users WHERE lower(email)=${input.email.trim().toLowerCase()}`
        : sql`SELECT u.id,u.status FROM support_tickets t JOIN users u ON u.id=t.user_id WHERE t.id=${input.ticketId}::uuid`));
      if (!user || user.status === 'DELETED') throw new NotFoundException('No open account uses this address.');
      if (input.ticketId && !rows(await tx.execute(sql`SELECT 1 FROM support_tickets WHERE id=${input.ticketId}::uuid AND user_id=${user.id}::uuid`)).length) throw new BadRequestException('That ticket belongs to another account.');
      await this.lock(tx, user.id);
      let row = await this.openCase(tx, user.id);
      const joined = Boolean(row);
      if (!row) [row] = rows(await tx.execute(sql`INSERT INTO account_deletion_cases(user_id,source,ticket_id,added_by,received_at,due_at)
        SELECT ${user.id}::uuid,${input.source},${input.ticketId ?? null}::uuid,${actor}::uuid,n.at,n.at+${policy.dueMs}::bigint*interval '1 millisecond'
        FROM (SELECT LEAST(${new Date(received).toISOString()}::timestamptz,clock_timestamp()) AS at) n RETURNING *`));
      // The link goes only to the address on the account, so a stranger's email cannot delete it. At most one an hour.
      if (row.state === 'waiting_for_owner') {
        const [recent] = rows(await tx.execute(sql`SELECT 1 FROM security_email_outbox WHERE user_id=${user.id}::uuid AND kind='deletion_confirm' AND created_at>clock_timestamp()-${policy.ownerLinkResendMs}::bigint*interval '1 millisecond' LIMIT 1`));
        if (!recent) await queueSecurityEmail(tx, { key: `deletion-confirm:${row.id}:${now}`, kind: 'deletion_confirm', userId: user.id, detail: { caseId: row.id } });
      }
      return { id: row.id as string, state: row.state as string, joined };
    });
  }
  async list(actor: string, group: 'open' | 'finished') {
    return this.transaction(async tx => {
      const { admin } = await this.staff(tx, actor);
      const found = rows(await tx.execute(sql`SELECT c.*,u.email,u.status AS account_status,${NAME} AS name FROM account_deletion_cases c JOIN users u ON u.id=c.user_id LEFT JOIN individual_profiles p ON p.user_id=u.id
        WHERE c.state IN (${list(group === 'open' ? OPEN_STATES : FINISHED_STATES)}) ORDER BY ${group === 'open' ? sql`c.due_at` : sql`c.finished_at DESC`},c.id LIMIT 200`));
      return { admin, deletionOn: config.ACCOUNT_DELETION_ENABLED, cases: found.map(row => this.staffView(row)) };
    });
  }
  private staffView(row: any) {
    // Shown until the last step, because the outside steps need the address.
    const closed = row.state === 'done' || String(row.email).endsWith(DELETED_EMAIL_DOMAIN);
    return { id: row.id, userId: row.user_id, email: closed ? null : row.email, name: closed ? null : row.name, state: row.state, source: row.source, ticketId: row.ticket_id, ownership: row.ownership,
      ownerConfirmedAt: iso(row.owner_confirmed_at), smallBalanceAgreed: row.small_balance_agreed, receivedAt: iso(row.received_at), dueAt: iso(row.due_at), finishedAt: iso(row.finished_at), reason: row.reason,
      firstAdmin: row.first_admin, firstDecidedAt: iso(row.first_decided_at), secondAdmin: row.second_admin, secondDecidedAt: iso(row.second_decided_at), refusedBy: row.refused_by };
  }
  async detail(actor: string, id: string) {
    return this.transaction(async tx => {
      const { admin } = await this.staff(tx, actor);
      const [row] = rows(await tx.execute(sql`SELECT c.*,u.email,u.status AS account_status,u.created_at AS joined_at,${NAME} AS name,f.email AS first_admin_email,s.email AS second_admin_email
        FROM account_deletion_cases c JOIN users u ON u.id=c.user_id LEFT JOIN individual_profiles p ON p.user_id=u.id LEFT JOIN users f ON f.id=c.first_admin LEFT JOIN users s ON s.id=c.second_admin WHERE c.id=${id}::uuid`));
      if (!row) throw new NotFoundException('Request not found');
      const reviewing = ['waiting_for_owner', 'to_review', 'approved_once'].includes(row.state);
      const recordKept = Boolean(rows(await tx.execute(sql`SELECT 1 FROM closed_account_records WHERE case_id=${id}::uuid`)).length);
      const steps = rows(await tx.execute(sql`SELECT step,service,state,attempts,last_error_code,done_at FROM account_deletion_steps WHERE case_id=${id}::uuid ORDER BY service,step`));
      return { ...this.staffView(row), admin, deletionOn: config.ACCOUNT_DELETION_ENABLED, accountCreatedAt: iso(row.joined_at), firstAdminEmail: row.first_admin_email, secondAdminEmail: row.second_admin_email,
        recordKept, ownAccount: row.user_id === actor, youApproved: row.first_admin === actor,
        blockers: reviewing ? await readBlockers(tx, row.user_id, row.small_balance_agreed) : [], preview: admin && reviewing ? await readPreview(tx, row.user_id) : null,
        steps: steps.map(step => ({ step: step.step, service: step.service, state: step.state, attempts: step.attempts, lastErrorCode: step.last_error_code, doneAt: iso(step.done_at) })) };
    });
  }

  // ── Platform Admins ───────────────────────────────────────────────────────

  private async caseForDecision(tx: any, id: string) {
    const [found] = rows(await tx.execute(sql`SELECT user_id FROM account_deletion_cases WHERE id=${id}::uuid`));
    if (!found) throw new NotFoundException('Request not found');
    await this.lock(tx, found.user_id);
    return rows(await tx.execute(sql`SELECT * FROM account_deletion_cases WHERE id=${id}::uuid FOR UPDATE`))[0];
  }
  private async requireClear(tx: any, row: any) {
    const blockers = await readBlockers(tx, row.user_id, row.small_balance_agreed);
    if (blockers.length) throw new ConflictException({ statusCode: 409, code: 'DELETION_BLOCKED', message: 'Something must be finished before this account can be deleted.', blockers });
  }
  async decide(actor: string, id: string, decision: 'approve' | 'refuse', reason?: string) {
    const why = reason?.trim() ?? '';
    if (decision === 'refuse' && (why.length < 3 || why.length > 500)) throw new BadRequestException('Write a reason. The person will read it.');
    const state = await this.transaction(async tx => {
      await this.admin(tx, actor);
      const row = await this.caseForDecision(tx, id);
      await this.differentPeople(tx, actor, [row.user_id]);
      if (decision === 'approve') {
        if (row.state === 'approved_once' && row.first_admin === actor) return row.state as string;
        if (row.state === 'waiting_for_owner') throw new ConflictException('The owner has not confirmed this request yet.');
        if (row.state !== 'to_review') throw new ConflictException('This request was already decided.');
        await this.requireClear(tx, row);
        await tx.execute(sql`UPDATE account_deletion_cases SET state='approved_once',first_admin=${actor}::uuid,first_decided_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=${id}::uuid`);
        return 'approved_once';
      }
      if (row.state === 'refused' && row.refused_by === actor && row.reason === why) return 'refused';
      if (!['waiting_for_owner', 'to_review', 'approved_once'].includes(row.state)) throw new ConflictException('This request was already decided.');
      await tx.execute(sql`UPDATE account_deletion_cases SET state='refused',refused_by=${actor}::uuid,reason=${why},finished_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=${id}::uuid`);
      await queueSecurityEmail(tx, { key: `deletion-refused:${id}`, kind: 'deletion_refused', userId: row.user_id, detail: { reason: why } });
      return 'refused';
    });
    this.logger.log(`ACCOUNT_DELETION_${state.toUpperCase()} ${id} by ${actor}`);
    return { id, state };
  }
  private async readyToClose(tx: any, actor: string, id: string) {
    await this.admin(tx, actor);
    const row = await this.caseForDecision(tx, id);
    await this.differentPeople(tx, actor, [row.user_id, ...(row.first_admin ? [row.first_admin] : [])]);
    if (row.state !== 'approved_once') throw new ConflictException('This request is not waiting for a second approval.');
    return row;
  }
  /** The second admin. Everything is checked again and the account closes in one change. This cannot be undone. */
  async confirm(actor: string, id: string, code: string): Promise<{ id: string; state: string }> {
    await this.transaction(tx => this.readyToClose(tx, actor, id));
    if (!config.ACCOUNT_DELETION_ENABLED) throw new ServiceUnavailableException({ statusCode: 503, code: 'DELETION_OFF', message: 'Deleting accounts is switched off. Nothing was deleted.' });
    const closed = await this.mfa.confirmAdminAction(actor, code, FINANCIAL_SECURITY_POLICY.recoveryCooldownMs, async tx => {
      const row = await this.readyToClose(tx, actor, id);
      // Held until the end, so no payment can arrive between the check and the closing.
      await tx.execute(sql`SELECT 1 FROM users WHERE id=${row.user_id}::uuid FOR UPDATE`);
      await tx.execute(sql`SELECT 1 FROM billing_wallets WHERE user_id=${row.user_id}::uuid FOR UPDATE`);
      await this.requireClear(tx, row);
      await tx.execute(sql`UPDATE account_deletion_cases SET state='deleting',second_admin=${actor}::uuid,second_decided_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=${id}::uuid`);
      await closeAccount(tx, row);
      return { id, state: 'deleting' };
    });
    this.logger.log(`ACCOUNT_DELETION_CLOSED ${id} by ${actor}`);
    return closed;
  }
  /** Ticks a step done outside CrimFig, or tries one of ours again now. */
  async step(actor: string, id: string, step: string): Promise<{ step: string; state: string }> {
    return this.transaction(async tx => {
      await this.admin(tx, actor);
      const row = await this.caseForDecision(tx, id);
      const [found] = rows(await tx.execute(sql`SELECT service,state FROM account_deletion_steps WHERE case_id=${id}::uuid AND step=${step} FOR UPDATE`));
      if (!found) throw new NotFoundException('Step not found');
      if (found.state === 'done') return { step, state: 'done' };
      if (row.state !== 'deleting') throw new ConflictException('This account is not being deleted.');
      if (found.service === 'outside') {
        await tx.execute(sql`UPDATE account_deletion_steps SET state='done',done_by=${actor}::uuid,done_at=clock_timestamp(),last_error_code=NULL WHERE case_id=${id}::uuid AND step=${step}`);
        return { step, state: 'done' };
      }
      await tx.execute(sql`UPDATE account_deletion_steps SET next_attempt_at=clock_timestamp() WHERE case_id=${id}::uuid AND step=${step} AND lease_token IS NULL`);
      return { step, state: 'waiting' };
    });
  }
  /** The locked name, email and country. Every viewing is saved with its reason, before anything is shown. */
  async record(actor: string, id: string, reason: string) {
    const why = reason.trim();
    if (why.length < 3) throw new BadRequestException('Write why you need to see this record.');
    return this.transaction(async tx => {
      await this.admin(tx, actor);
      const [found] = rows(await tx.execute(sql`SELECT * FROM closed_account_records WHERE case_id=${id}::uuid`));
      if (!found) throw new NotFoundException('No record was kept for this account.');
      await tx.execute(sql`INSERT INTO closed_account_record_views(user_id,viewed_by,reason) VALUES(${found.user_id}::uuid,${actor}::uuid,${why})`);
      return { name: found.full_name, email: found.email, country: found.country, owedUsdCents: found.owed_usd_cents, closedAt: iso(found.closed_at), keepUntil: iso(found.keep_until) };
    });
  }

  /** One email for each admin, 7 days before the deadline. */
  async remind(): Promise<number> {
    return this.transaction(async tx => {
      const due = rows(await tx.execute(sql`SELECT id,due_at FROM account_deletion_cases WHERE state IN (${list(OPEN_STATES)}) AND reminded_at IS NULL
        AND due_at<=clock_timestamp()+${policy.remindMs}::bigint*interval '1 millisecond' ORDER BY due_at LIMIT 50 FOR UPDATE SKIP LOCKED`));
      if (!due.length) return 0;
      const admins = await readPlatformAccounts(tx, 'super_admin', 'auth');
      for (const row of due) {
        for (const userId of admins) await queueSecurityEmail(tx, { key: `deletion-due:${row.id}:${userId}`, kind: 'deletion_due', userId, detail: { caseId: row.id, dueAt: iso(row.due_at)! } });
        await tx.execute(sql`UPDATE account_deletion_cases SET reminded_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=${row.id}::uuid`);
      }
      return due.length;
    });
  }
}
