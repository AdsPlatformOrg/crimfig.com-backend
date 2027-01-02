import {
  BadRequestException, ConflictException, ForbiddenException, HttpException, Inject, Injectable, NotFoundException, ServiceUnavailableException,
} from "@nestjs/common";
import { sql } from "drizzle-orm";
import { isAnyPlatformAdmin, queueSecurityEmail, readPlatformAccounts } from "@crimfig/database/schema";
import {
  APPROVAL_COMPUTER_POLICY as rules, FINANCIAL_SECURITY_POLICY as policy, financialKeyId, signComputerOrder, verifyComputerRequest, type ComputerOrder,
} from "@crimfig/shared";
import { config } from "../../config/config";
import { MfaService } from "../mfa/mfa.service";
import { isPlatformAdministrator } from "../mfa/mfa.policy";

const rows = (r: any): any[] => r.rows ?? r;
const iso = (value: unknown) => (value ? new Date(value as string).toISOString() : null);
const NAME = sql`COALESCE(NULLIF(TRIM(p.full_name),''),NULLIF(TRIM(p.display_name),''))`;

/**
 * PLAN-0194. An admin asks to register their computer and a different admin approves it with an authenticator code.
 * PLAN-0220: any Platform Admin can register one. That gives no power to approve: the gateway also needs Withdrawal approvals access, held for 48 hours.
 * Auth only signs the decision. The Ads API schedule registers it with its own limited database login.
 */
@Injectable()
export class ApprovalComputersService {
  constructor(@Inject("DATABASE") private readonly db: any, private readonly mfa: MfaService) {}

  private signingKey(): string {
    const key = config.FINANCIAL_AUTH.SIGNING_PRIVATE_KEY;
    try { if (key && financialKeyId(key)) return key; } catch { /* Reported below without key details. */ }
    throw new ServiceUnavailableException("Computer approvals are not configured");
  }
  private async transaction<T>(userId: string, work: (tx: any) => Promise<T>): Promise<T> {
    return this.db.transaction(async (tx: any) => {
      await tx.execute(sql`SET LOCAL lock_timeout='3s'`);
      await tx.execute(sql`SET LOCAL statement_timeout='8s'`);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`approval-computer:${userId}`},0))`);
      return work(tx);
    });
  }
  private async identity(tx: any, userId: string): Promise<{ person_id: string; active: boolean } | undefined> {
    return rows(await tx.execute(sql`SELECT person_id,active FROM auth_financial_identities WHERE user_id=${userId}::uuid`))[0];
  }
  /** An account with no record yet counts as its own person, which is what the database would record. */
  private async person(tx: any, userId: string) {
    return (await this.identity(tx, userId))?.person_id ?? `account:${userId}`;
  }
  /** Platform Admins who can also open the Billing administration console, where requests are decided. */
  private async approvers(tx: any): Promise<string[]> {
    const lists = await Promise.all([readPlatformAccounts(tx, "super_admin", "auth"), readPlatformAccounts(tx, "super_admin", "auth_finance")]);
    const billing = await readPlatformAccounts(tx, "super_admin", "billing");
    return [...new Set(lists.flat())].filter((id) => billing.includes(id));
  }

  private async jobRunning(tx: any): Promise<boolean> {
    return !!rows(await tx.execute(sql`SELECT 1 FROM approval_computer_job WHERE seen_at>clock_timestamp()-${rules.jobSilentMs}::bigint*interval '1 millisecond'`)).length;
  }
  /** Nothing is accepted that could not be carried out. */
  private async requireJob(tx: any) {
    if (!(await this.jobRunning(tx))) throw new ServiceUnavailableException("Computers cannot be registered right now. Nothing was changed. Try again later.");
  }

  async request(userId: string, input: { requestId: string; publicKey: string; signature: string }) {
    const keyId = verifyComputerRequest({ ...input, userId });
    if (!keyId) throw new BadRequestException("This computer's key could not be checked. Set it up again.");
    this.signingKey();
    return this.transaction(userId, async (tx) => {
      if (!(await isAnyPlatformAdmin(tx, userId))) throw new ForbiddenException("Only a Platform Admin can register a computer.");
      if ((await this.identity(tx, userId))?.active === false)
        throw new ForbiddenException("Withdrawal approval was stopped for your account. It cannot be restarted here.");
      await tx.execute(sql`UPDATE approval_computer_requests SET state='expired',updated_at=clock_timestamp()
        WHERE user_id=${userId}::uuid AND state='waiting' AND expires_at<=clock_timestamp()`);
      const [same] = rows(await tx.execute(sql`SELECT user_id,key_id,state,expires_at FROM approval_computer_requests WHERE id=${input.requestId}::uuid`));
      if (same) {
        if (same.user_id !== userId || same.key_id !== keyId) throw new ConflictException("This request was already used. Start again.");
        return { id: input.requestId, state: same.state as string, expiresAt: iso(same.expires_at) };
      }
      const [busy] = rows(await tx.execute(sql`SELECT state,key_id FROM approval_computer_requests
        WHERE (user_id=${userId}::uuid AND state IN ('waiting','approved')) OR (key_id=${keyId} AND state IN ('waiting','approved','registered','removing','removed')) ORDER BY state LIMIT 1`));
      if (busy) throw new ConflictException(["waiting", "approved"].includes(busy.state) ? "You already have a request open." : busy.state === "registered"
        ? "This computer is already registered." : "This computer was removed and its key cannot be used again. Set it up again.");
      await this.requireJob(tx);
      const [{ count }] = rows(await tx.execute(sql`SELECT count(*)::integer AS count FROM approval_computer_requests WHERE user_id=${userId}::uuid AND approval IS NULL AND requested_at>clock_timestamp()-interval '24 hours' AND state<>'registered'`));
      if (count >= rules.requestsPerDay) throw new HttpException("You asked too many times today. Try again tomorrow.", 429);
      const [saved] = rows(await tx.execute(sql`INSERT INTO approval_computer_requests(id,user_id,key_id,public_key,expires_at)
        VALUES(${input.requestId}::uuid,${userId}::uuid,${keyId},${input.publicKey},clock_timestamp()+make_interval(secs=>${rules.requestLifetimeMs / 1000}))
        ON CONFLICT DO NOTHING RETURNING expires_at`));
      if (!saved) throw new ConflictException("This request could not be saved. Refresh and try again.");
      const [asker] = rows(await tx.execute(sql`SELECT email FROM users WHERE id=${userId}::uuid`));
      for (const admin of (await this.approvers(tx)).filter((id) => id !== userId))
        await queueSecurityEmail(tx, { key: `computer-waiting:${input.requestId}:${admin}`, kind: "computer_waiting", userId: admin, detail: { requester: asker.email } });
      return { id: input.requestId, state: "waiting", expiresAt: iso(saved.expires_at) };
    });
  }

  /** Never includes another admin's key ID: the approver has to ask them for it. */
  async list(userId: string) {
    const admin = await isPlatformAdministrator(this.db, userId);
    // Admins of Ads or Billing alone see their own computer, and nobody else's.
    if (!admin && !(await isAnyPlatformAdmin(this.db, userId))) throw new ForbiddenException("Platform Admin required");
    const all = rows(await this.db.execute(sql`SELECT r.id,r.user_id,r.key_id,r.requested_at,r.expires_at,r.decided_at,r.usable_from,u.email,${NAME} AS name,
      CASE WHEN r.state='waiting' AND r.expires_at<=clock_timestamp() THEN 'expired' ELSE r.state END AS state
      FROM approval_computer_requests r JOIN users u ON u.id=r.user_id LEFT JOIN individual_profiles p ON p.user_id=r.user_id
      WHERE r.user_id=${userId}::uuid OR r.state IN ('waiting','registered','removing') ORDER BY r.requested_at DESC,r.id LIMIT 200`));
    const mine = await this.person(this.db, userId), samePerson = new Set(rows(await this.db.execute(
      sql`SELECT user_id FROM auth_financial_identities WHERE person_id=${mine}`)).map((r) => r.user_id));
    const { totpConfigured, activeFrom } = await this.authenticator(userId);
    const others = (await this.approvers(this.db)).filter((id) => id !== userId && !samePerson.has(id));
    const ready = others.length ? rows(await this.db.execute(sql`SELECT count(DISTINCT d.user_id)::integer AS count FROM mfa_devices d WHERE d.type='TOTP' AND d.is_verified
      AND d.revoked_at IS NULL AND d.confirmed_at<=clock_timestamp()-${policy.recoveryCooldownMs}::bigint*interval '1 millisecond'
      AND d.user_id IN (${sql.join(others.map((id) => sql`${id}::uuid`), sql`,`)})`))[0].count : 0;
    const who = (r: any) => ({ id: r.id, name: r.name as string | null, email: r.email as string });
    return {
      actorId: userId,
      canRequest: true,
      withdrawalAccess: await this.withdrawalAccess(userId),
      registrationRunning: await this.jobRunning(this.db),
      // An admin who cannot confirm computers only learns whether somebody can.
      otherApprovers: (admin ? ready : Math.min(ready, 1)) as number,
      authenticator: !totpConfigured ? "missing" : activeFrom && Date.parse(activeFrom) <= Date.now() ? "ready" : "waiting",
      authenticatorReadyFrom: activeFrom,
      own: all.filter((r) => r.user_id === userId).slice(0, 20).map((r) => ({ id: r.id, keyId: r.key_id, state: r.state, requestedAt: iso(r.requested_at), expiresAt: iso(r.expires_at), usableFrom: iso(r.usable_from) })),
      waiting: admin ? all.filter((r) => r.state === "waiting" && r.user_id !== userId).map((r) => ({ ...who(r), requestedAt: iso(r.requested_at), expiresAt: iso(r.expires_at), samePerson: samePerson.has(r.user_id) })) : [],
      registered: admin ? all.filter((r) => ["registered", "removing"].includes(r.state)).map((r) => ({ ...who(r), own: r.user_id === userId, state: r.state, usableFrom: iso(r.usable_from) })) : [],
    };
  }
  /** When this account can approve, apart from its computer. The screen shows it; the gateway checks each part itself. */
  private async withdrawalAccess(userId: string): Promise<{ given: boolean; readyFrom: string | null }> {
    const wait = sql`${policy.recoveryCooldownMs}::bigint*interval '1 millisecond'`;
    const [access] = rows(await this.db.execute(sql`SELECT g.valid_from+${wait} AS access_from,i.recovery_cleared_at,i.active IS NOT FALSE AS allowed,
        (SELECT max(d.confirmed_at)+${wait} FROM mfa_devices d WHERE d.user_id=g.user_id AND d.type='TOTP' AND d.is_verified AND d.revoked_at IS NULL) AS authenticator_from
      FROM platform_user_role_grants g JOIN users u ON u.id=g.user_id LEFT JOIN auth_financial_identities i ON i.user_id=g.user_id
      WHERE g.user_id=${userId}::uuid AND g.role_key='super_admin' AND g.scope='auth_finance' AND g.state='active' AND u.status='ACTIVE'
        AND g.valid_from<=clock_timestamp() AND (g.expires_at IS NULL OR g.expires_at>clock_timestamp())`));
    if (!access) return { given: false, readyFrom: null };
    if (!access.allowed || !access.authenticator_from) return { given: true, readyFrom: null };
    const times = [access.access_from, access.authenticator_from, access.recovery_cleared_at].filter(Boolean).map((at) => new Date(at).getTime());
    return { given: true, readyFrom: new Date(Math.max(...times)).toISOString() };
  }
  private async authenticator(userId: string) {
    const [device] = rows(await this.db.execute(sql`SELECT max(confirmed_at) AS at FROM mfa_devices WHERE user_id=${userId}::uuid AND type='TOTP' AND is_verified AND revoked_at IS NULL`));
    return { totpConfigured: !!device?.at, activeFrom: device?.at ? new Date(new Date(device.at).getTime() + policy.computerApprovalWaitMs).toISOString() : null };
  }

  /** For steps that only stop or take away access, so they need no authenticator code. */
  private async requireAdmin(tx: any, userId: string) {
    const active = rows(await tx.execute(sql`SELECT 1 FROM users WHERE id=${userId}::uuid AND status='ACTIVE'`)).length;
    if (!active || !(await isPlatformAdministrator(tx, userId))) throw new ForbiddenException("Only a Platform Admin can confirm this action.");
  }
  /** The request, locked, if this admin may still decide it. */
  private async open(tx: any, userId: string, id: string) {
    const [request] = rows(await tx.execute(sql`SELECT *,expires_at<=clock_timestamp() AS overdue FROM approval_computer_requests WHERE id=${id}::uuid FOR UPDATE`));
    if (!request) throw new NotFoundException("Request not found");
    const deciderPerson = await this.person(tx, userId);
    if (request.user_id === userId || deciderPerson === await this.person(tx, request.user_id)) throw new ForbiddenException("A different person must decide this.");
    if (request.state !== "waiting" || request.overdue) throw new ConflictException("This request expired or was already decided.");
    return { request, deciderPerson };
  }
  private async finish(tx: any, userId: string, request: any, state: "approved" | "refused", order: ComputerOrder | null) {
    await tx.execute(sql`UPDATE approval_computer_requests SET state=${state},decided_by=${userId}::uuid,decided_at=clock_timestamp(),
      approval=${order && JSON.stringify(order)}::jsonb,updated_at=clock_timestamp() WHERE id=${request.id}::uuid`);
    if (state === "refused") await queueSecurityEmail(tx, { key: `computer-refused:${request.id}`, kind: "computer_refused", userId: request.user_id });
    return { id: request.id as string, state: state as string };
  }

  async decide(userId: string, id: string, input: { decision: "approve" | "refuse"; code?: string; keyIdEnding?: string }) {
    if (input.decision !== "approve") return this.transaction(userId, async (tx) => {
      await this.requireAdmin(tx, userId);
      return this.finish(tx, userId, (await this.open(tx, userId, id)).request, "refused", null);
    });
    const ending = (input.keyIdEnding ?? "").trim().toLowerCase(), code = input.code ?? "";
    if (!new RegExp(`^[a-f0-9]{${rules.keyEndingLength}}$`).test(ending)) throw new BadRequestException(`Enter the last ${rules.keyEndingLength} characters of the key ID.`);
    if (code.length !== 6) throw new BadRequestException("Enter the code from your authenticator app.");
    const key = this.signingKey();
    // The key ID comes first, so a wrong one does not use up the code. The count is saved, not rolled back by an error.
    const wrong = await this.transaction(userId, async (tx) => {
      await this.requireAdmin(tx, userId);
      const { request } = await this.open(tx, userId, id);
      await this.requireJob(tx);
      if (request.key_id.endsWith(ending)) return null;
      const tries = request.wrong_endings + 1;
      await tx.execute(sql`UPDATE approval_computer_requests SET wrong_endings=${tries},updated_at=clock_timestamp() WHERE id=${id}::uuid`);
      if (tries < rules.maxWrongEndings) return "KEY_ID_REJECTED";
      await this.finish(tx, userId, request, "refused", null);
      return "REQUEST_CLOSED";
    });
    if (wrong) throw new ForbiddenException({ statusCode: 403, code: wrong,
      message: wrong === "REQUEST_CLOSED" ? "The key ID was wrong too many times, so this request was closed. They can ask again." : "The key ID does not match. Ask them to read it again." });
    return this.mfa.confirmAdminAction(userId, code, policy.computerApprovalWaitMs, async (tx) => {
      const { request, deciderPerson } = await this.open(tx, userId, id);
      await this.requireJob(tx);
      if (!(await isAnyPlatformAdmin(tx, request.user_id))) throw new ConflictException("This person is no longer a Platform Admin.");
      await tx.execute(sql`INSERT INTO auth_financial_identities(user_id,person_id,active,recovery_cleared_at)
        VALUES(${request.user_id}::uuid,${`account:${request.user_id}`},true,clock_timestamp()+${policy.recoveryCooldownMs}::bigint*interval '1 millisecond') ON CONFLICT(user_id) DO NOTHING`);
      const identity = await this.identity(tx, request.user_id);
      if (!identity?.active) throw new ConflictException("Withdrawal approval was stopped for this account. It cannot be restarted here.");
      return this.finish(tx, userId, request, "approved", signComputerOrder({ kind: "register", requestId: id, keyId: request.key_id, publicKey: request.public_key, actorId: request.user_id,
        personId: identity.person_id, deciderId: userId, deciderPersonId: deciderPerson, issuedAt: Date.now() }, key));
    });
  }

  async cancel(userId: string, id: string) {
    return this.transaction(userId, async (tx) => {
      const [row] = rows(await tx.execute(sql`UPDATE approval_computer_requests SET state='cancelled',updated_at=clock_timestamp()
        WHERE id=${id}::uuid AND user_id=${userId}::uuid AND state='waiting' RETURNING id`));
      if (!row) throw new ConflictException("This request can no longer be cancelled.");
      return { id, state: "cancelled" };
    });
  }

  /** Your own computer needs no code: this only takes access away. Another admin's computer does. */
  async remove(userId: string, id: string, code?: string) {
    const key = this.signingKey();
    const work = async (tx: any, ownOnly: boolean) => {
      const [request] = rows(await tx.execute(sql`SELECT * FROM approval_computer_requests WHERE id=${id}::uuid FOR UPDATE`));
      if (!request) throw new NotFoundException("Computer not found");
      if (ownOnly && request.user_id !== userId) throw new BadRequestException("Enter the code from your authenticator app.");
      // A removal that is still waiting can be signed again, for example after Auth's signing key changed.
      if (!["registered", "removing"].includes(request.state)) throw new ConflictException("This computer is not registered now. Refresh the list.");
      const order = signComputerOrder({ kind: "remove", requestId: id, keyId: request.key_id, publicKey: request.public_key, actorId: request.user_id,
        personId: await this.person(tx, request.user_id), deciderId: userId, deciderPersonId: await this.person(tx, userId), issuedAt: Date.now() }, key);
      await tx.execute(sql`UPDATE approval_computer_requests SET state='removing',removed_by=${userId}::uuid,removal=${JSON.stringify(order)}::jsonb,updated_at=clock_timestamp() WHERE id=${id}::uuid`);
      return { id, state: "removing" };
    };
    return code ? this.mfa.confirmAdminAction(userId, code, policy.recoveryCooldownMs, (tx) => work(tx, false)) : this.transaction(userId, (tx) => work(tx, true));
  }
}
