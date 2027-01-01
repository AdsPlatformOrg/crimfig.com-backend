import { Pool } from 'pg';
import { EvidenceFactSource, EvidenceProvider, FINANCIAL_SECURITY_POLICY as policy, ProviderTransferRow, WithdrawalBinding,
  readPrivateResponse, signPrivateRequest, withdrawalDigest } from '@crimfig/shared';
import { ownerMoney, WAITING_WITHDRAWALS } from './money-facts';

/** A new account, bank account or recent security change needs a second reviewer for a week. */
const RECENT_CHANGE_MS = 7 * 24 * 60 * 60 * 1000;

/** Reads Billing and Auth records with SELECT-only credentials. */
export class PostgresEvidenceSource implements EvidenceFactSource {
  constructor(private readonly pool: Pool, private readonly clock: () => number = Date.now) {}
  /** The only people the gateway accepts. Withdrawal approvals access must be 48 hours old (PLAN-0220), so a computer registered early gives nobody a head start. */
  async platformAdmins() {
    const { rows } = await this.pool.query(`SELECT DISTINCT u.id AS actor_id,i.person_id FROM platform_user_role_grants g
      JOIN users u ON u.id=g.user_id JOIN platform_roles r ON r.key=g.role_key JOIN auth_financial_identities i ON i.user_id=u.id
      WHERE g.role_key='super_admin' AND g.scope='auth_finance' AND 'auth_finance'=ANY(r.scopes) AND g.state='active'
      AND g.valid_from<=clock_timestamp()-$1::bigint*interval '1 millisecond' AND (g.expires_at IS NULL OR g.expires_at>clock_timestamp())
      AND u.status='ACTIVE' AND u.mfa_enabled AND i.active AND i.recovery_cleared_at<=clock_timestamp()
      AND EXISTS(SELECT 1 FROM mfa_devices d WHERE d.user_id=u.id AND d.type='TOTP' AND d.is_verified AND d.revoked_at IS NULL
        AND d.confirmed_at<=clock_timestamp()-$1::bigint*interval '1 millisecond')`, [policy.recoveryCooldownMs]);
    return rows.map(r => ({ actorId: r.actor_id as string, personId: r.person_id as string }));
  }
  /** Only turns the Paystack balance into dollars for the exposure limits. It never prices a payment, and an old rate does not stop withdrawals. */
  async nairaPerUsd() {
    const { rows } = await this.pool.query(`SELECT usd_to_ngn FROM billing_exchange_rates WHERE refused_reason IS NULL
      AND source::text IN ('monierate','manual','exchangerate_api') ORDER BY (source::text<>'exchangerate_api') DESC,fetched_at DESC LIMIT 1`);
    const rate = Number(rows[0]?.usd_to_ngn);
    if (!Number.isFinite(rate) || rate <= 0) throw new Error('Exchange rate unavailable');
    // Balance is in kobo and limits are in cents, so naira per dollar equals kobo per cent.
    return rate;
  }
  async openReferences() { return (await this.pool.query(`${WAITING_WITHDRAWALS} ORDER BY t.created_at LIMIT 1000`)).rows.map(r => r.reference as string); }
  async emailOf(userId: string): Promise<string | null> { return (await this.pool.query('SELECT email FROM users WHERE id::text=$1', [userId])).rows[0]?.email ?? null; }
  async money(binding: WithdrawalBinding) {
    const db = await this.pool.connect();
    try {
      await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); await db.query("SET LOCAL statement_timeout='3s'");
      const facts = (await db.query(`SELECT u.created_at AS account_created,u.is_email_verified,i.person_id,i.active,i.recovery_cleared_at,
        b.id AS bank_id,b.is_verified,b.recipient_code,b.updated_at AS bank_version
        FROM users u JOIN auth_financial_identities i ON i.user_id=u.id
        JOIN billing_bank_accounts b ON b.user_id=u.id AND b.id::text=split_part($2,':',1)
        WHERE u.id=$1 AND u.status='ACTIVE'`, [binding.ownerId, binding.destinationVersion])).rows[0];
      if (!facts?.is_email_verified || !facts.is_verified || facts.recipient_code !== binding.recipientCode
        || `${facts.bank_id}:${new Date(facts.bank_version).toISOString()}` !== binding.destinationVersion) throw new Error('Withdrawal facts unavailable');
      const money = await ownerMoney(db, binding.ownerId, binding.environment, binding.reference);
      await db.query('COMMIT');
      if (!money || money.thisPendingUsdCents !== binding.amountUsdCents || money.metadata.authorityDigest !== withdrawalDigest(binding)) throw new Error('Reservation does not match the approved withdrawal');
      const recovery = new Date(facts.recovery_cleared_at).getTime() - policy.recoveryCooldownMs, bankAdded = new Date(facts.bank_version).getTime(), now = this.clock();
      return { clearedUsdCents: money.held ? 0 : money.clearedUsdCents, reservedUsdCents: Math.min(money.lockedUsdCents, money.thisPendingUsdCents), destinationVerifiedAt: bankAdded,
        lastAccountRecoveryAt: recovery, identityMatches: facts.active === true && facts.person_id === binding.ownerPersonId,
        elevatedRisk: now - Math.max(recovery, bankAdded, new Date(facts.account_created).getTime()) < RECENT_CHANGE_MS };
    } catch (error) { await db.query('ROLLBACK'); throw error; } finally { db.release(); }
  }
}

/** Asks the gateway for read-only Paystack facts, so this service never holds a Paystack key. */
export class GatewayEvidenceProvider implements EvidenceProvider {
  constructor(private readonly origin: string, private readonly keyId: string, private readonly privateKey: string,
    private readonly authorityKeys: Readonly<Record<string, string>>, private readonly environment: 'test' | 'live', private readonly request: typeof fetch = fetch) {}
  private async observe(input: object): Promise<any> {
    const path = '/internal/v1/provider/observe', request = signPrivateRequest(path, input, this.keyId, this.privateKey);
    const response = await this.request(`${this.origin}${path}`, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12_000),
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request) });
    if (!response.ok) throw new Error('Provider evidence unavailable');
    return readPrivateResponse(await response.json() as any, request, this.authorityKeys);
  }
  async balanceKobo() {
    const naira = ((await this.observe({ kind: 'balance' })).balances as any[]).filter(b => b.currency === 'NGN');
    if (naira.length !== 1 || !Number.isSafeInteger(naira[0].balance)) throw new Error('Provider balance unavailable');
    return naira[0].balance as number;
  }
  async transfersSince(from: number) {
    const rows: ProviderTransferRow[] = [];
    for (let page = 1; page <= 20; page++) {
      const result = await this.observe({ kind: 'transfers', from, page });
      if (!Number.isSafeInteger(result.total) || !Array.isArray(result.transfers)) throw new Error('Provider transfer list unavailable');
      if (result.transfers.some((t: any) => t.domain !== this.environment)) throw new Error('Provider environment mismatch');
      rows.push(...result.transfers);
      if (rows.length >= result.total) return rows;
      if (!result.transfers.length) break;
    }
    throw new Error('Provider transfer list incomplete');
  }
  verify(reference: string) { return this.observe({ kind: 'verify', reference }); }
}
