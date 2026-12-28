import { createHash } from 'crypto';
import { Pool, PoolClient } from 'pg';
import { IndependentQuoteSource, OwnerAvailability, PayoutTerms, payoutWithinBinding, payoutRange, WithdrawalBinding, WithdrawalRequestInput, FINANCIAL_SECURITY_POLICY as policy, withdrawalDigest } from '@crimfig/shared';
import { netWithdrawalQuote } from '../modules/withdrawals/withdrawal-fees';
import { ownerMoney, WAITING_WITHDRAWALS } from './money-facts';

const uuid = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(v);
const time = (v: unknown) => new Date(v as string).getTime();
const bankWaitOver = (version: unknown) => Date.now() - time(version) >= policy.destinationCooldownMs;
const identityReady = (r: any) => r.active === true && !!r.person_id && Number.isFinite(time(r.recovery_cleared_at)) && time(r.recovery_cleared_at) <= Date.now();

/** Separate read-only credentials. It decides who may ask and what may be sent, without trusting Billing's answers. */
export class PostgresQuoteSource implements IndependentQuoteSource {
  constructor(private readonly pool: Pool) {}
  private async read<T>(work: (db: PoolClient) => Promise<T>): Promise<T> {
    const db = await this.pool.connect();
    try {
      await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); await db.query("SET LOCAL statement_timeout='3s'");
      const result = await work(db); await db.query('COMMIT'); return result;
    } catch (error) { await db.query('ROLLBACK'); throw error; } finally { db.release(); }
  }
  async binding(input: WithdrawalRequestInput): Promise<WithdrawalBinding> {
    if (![input.userId, input.requestId, input.quoteId, input.bankAccountId].every(uuid)
      || !Number.isSafeInteger(input.amountUsdCents) || input.amountUsdCents < policy.minimumWithdrawalUsdCents || input.amountUsdCents > policy.withdrawalUsdCents) throw new Error('Invalid withdrawal quote identity');
    const reference = 'wd_' + createHash('sha256').update(input.userId + ':' + input.requestId.toLowerCase()).digest('hex').slice(0, 40);
    return this.read(async db => {
      const { rows } = await db.query(`SELECT e.raw_payload AS quote,u.status,u.is_email_verified,i.person_id,i.active,i.recovery_cleared_at,
        b.is_verified,b.recipient_code,b.bank_code,b.account_number,b.updated_at AS bank_version
        FROM billing_provider_events e
        JOIN users u ON u.id=$2 JOIN auth_financial_identities i ON i.user_id=u.id
        JOIN billing_bank_accounts b ON b.id=$3 AND b.user_id=u.id
        WHERE e.provider='paystack' AND e.reference=$1 AND e.event_type='internal.withdrawal.quote'`, [`internal.withdrawal.quote:${reference}`, input.userId, input.bankAccountId]);
      const r = rows[0], q = r?.quote;
      if (!r || r.status !== 'ACTIVE' || !r.is_email_verified || !identityReady(r) || !r.is_verified || !bankWaitOver(r.bank_version)
        || q?.quoteId !== input.quoteId || q.userId !== input.userId
        || q.bankAccountId !== input.bankAccountId || q.amountUsdCents !== input.amountUsdCents || q.reference !== reference
        || q.requestId !== input.requestId.toLowerCase() || q.recipientCode !== r.recipient_code || !(Date.parse(q.expiresAt) > Date.now())) throw new Error('Owned current withdrawal quote unavailable');
      const money = await ownerMoney(db, input.userId, q.domain, reference);
      // A repeated confirmation finds its own money already set aside.
      if (!money || money.clearedUsdCents < input.amountUsdCents
        || (money.thisPendingUsdCents ? money.thisPendingUsdCents !== input.amountUsdCents : money.balanceUsdCents < input.amountUsdCents)) throw new Error('Not enough available money');
      const binding: WithdrawalBinding = { reference, requestId: q.requestId, ownerId: input.userId, ownerPersonId: r.person_id,
        destinationKey: createHash('sha256').update(JSON.stringify(['NGN', r.bank_code, r.account_number])).digest('hex'),
        destinationVersion: `${input.bankAccountId}:${new Date(r.bank_version).toISOString()}`, recipientCode: r.recipient_code,
        amountUsdCents: q.amountUsdCents, ...payoutRange(q.netKobo), quoteId: q.quoteId, environment: q.domain, policyVersion: policy.version };
      withdrawalDigest(binding); return binding;
    });
  }
  async availability(userId: string, environment: string): Promise<OwnerAvailability> {
    if (!uuid(userId)) throw new Error('Invalid account');
    return this.read(async db => {
      const user = (await db.query(`SELECT u.status,u.is_email_verified,i.person_id,i.active,i.recovery_cleared_at FROM users u
        LEFT JOIN auth_financial_identities i ON i.user_id=u.id WHERE u.id=$1`, [userId])).rows[0];
      const money = await ownerMoney(db, userId, environment);
      const availableUsdCents = money ? Math.min(money.balanceUsdCents, money.clearedUsdCents) : 0;
      const answer = (reason: OwnerAvailability['reason'], readyAt: number | null = null): OwnerAvailability =>
        ({ availableUsdCents, canRequest: reason === null, reason, readyAt: readyAt === null ? null : new Date(readyAt).toISOString() });
      if (user?.status !== 'ACTIVE') return answer('account_not_active');
      if (!user.is_email_verified) return answer('email_not_verified');
      const banks = (await db.query('SELECT updated_at FROM billing_bank_accounts WHERE user_id=$1 AND is_verified AND recipient_code IS NOT NULL', [userId])).rows;
      if (!banks.length || !user.person_id) return answer('bank_account_needed');
      if (!user.active) return answer('contact_support');
      const readyAt = Math.max(time(user.recovery_cleared_at), Math.min(...banks.map(b => time(b.updated_at))) + policy.destinationCooldownMs);
      if (readyAt > Date.now()) return answer('waiting_period', readyAt);
      return answer(availableUsdCents < policy.minimumWithdrawalUsdCents ? 'below_minimum' : null);
    });
  }
  async waiting(): Promise<string[]> {
    // A request whose rate moved too far waits for its owner, not for an admin.
    return (await this.pool.query(`${WAITING_WITHDRAWALS} AND w.status='pending' AND t.metadata LIKE '%"dispatch":"not_started"%'
      AND t.metadata NOT LIKE '%"confirmAgain":true%' ORDER BY t.created_at LIMIT 1000`)).rows.map(r => r.reference);
  }
  /** Details come from the gateway's own read-only connection and must still match the approved destination. */
  async reviewDetails(binding: WithdrawalBinding) {
    return this.read(async db => {
      const { rows } = await db.query(`SELECT u.email,p.display_name,b.id,b.bank_name,b.account_number,b.account_name,b.updated_at
        FROM billing_bank_accounts b JOIN users u ON u.id=b.user_id LEFT JOIN individual_profiles p ON p.user_id=u.id
        WHERE b.id::text=split_part($1,':',1) AND b.user_id=$2 AND b.recipient_code=$3`, [binding.destinationVersion, binding.ownerId, binding.recipientCode]);
      const r = rows[0];
      if (!r || `${r.id}:${new Date(r.updated_at).toISOString()}` !== binding.destinationVersion) throw new Error('Bank account changed since this request');
      const money = await ownerMoney(db, binding.ownerId, binding.environment, binding.reference);
      return { ownerEmail: r.email as string, ownerName: (r.display_name || null) as string | null, bankName: r.bank_name as string,
        accountEnding: String(r.account_number).slice(-4), accountName: r.account_name as string,
        availableUsdCents: money ? Math.min(money.clearedUsdCents, money.balanceUsdCents + money.thisPendingUsdCents) : 0 };
    });
  }
  async linkedPeople(binding: WithdrawalBinding, personIds: string[]): Promise<string[]> {
    if (!personIds.length) return [];
    // The owner's past bank accounts count too, so moving money through a second account does not hide the link.
    return (await this.pool.query(`SELECT DISTINCT i.person_id FROM auth_financial_identities i JOIN auth_financial_destinations d ON d.user_id=i.user_id
      WHERE i.person_id=ANY($1::text[]) AND (d.destination_key=$2 OR d.destination_key IN (SELECT destination_key FROM auth_financial_destinations WHERE user_id=$3))`,
      [personIds, binding.destinationKey, binding.ownerId])).rows.map(r => r.person_id);
  }
  async payout(binding: WithdrawalBinding, attempt: number): Promise<PayoutTerms | null> {
    if (!Number.isSafeInteger(attempt) || attempt < 1) return null;
    const { rows } = await this.pool.query(`SELECT t.metadata,t.amount_usd_cents,t.amount_ngn_kobo,t.user_id,t.status,
      w.status AS withdrawal_status,w.user_id AS withdrawal_owner,w.amount_usd_cents AS withdrawal_usd,
      w.amount_ngn_kobo AS withdrawal_kobo,w.paystack_transfer_reference AS withdrawal_reference,
      wallet.locked_usd_cents,b.recipient_code,b.is_verified,b.updated_at AS bank_version,b.id AS bank_id,
      i.person_id,i.active,i.recovery_cleared_at,u.status AS user_status,u.is_email_verified,x.id AS rate_id,x.usd_to_ngn,x.source AS rate_source,x.fetched_at
      FROM billing_transactions t JOIN billing_withdrawal_requests w ON w.transaction_id=t.id
      JOIN billing_bank_accounts b ON b.id=w.bank_account_id AND b.user_id=t.user_id
      JOIN users u ON u.id=t.user_id JOIN auth_financial_identities i ON i.user_id=u.id
      JOIN billing_wallets wallet ON wallet.user_id=t.user_id
      JOIN billing_exchange_rates x ON x.id=t.exchange_rate_id
      WHERE t.reference=$1 AND t.type='wallet_withdraw' AND t.provider='paystack'`, [binding.reference]);
    const r = rows[0]; if (!r) return null;
    let meta: any; try { meta = JSON.parse(r.metadata || '{}'); } catch { return null; }
    const reserved = r.user_id === binding.ownerId && r.person_id === binding.ownerPersonId && identityReady(r) && r.user_status === 'ACTIVE' && r.is_email_verified === true
      && r.is_verified === true && r.recipient_code === binding.recipientCode
      && `${r.bank_id}:${new Date(r.bank_version).toISOString()}` === binding.destinationVersion
      && r.amount_usd_cents === binding.amountUsdCents && r.withdrawal_owner === binding.ownerId && r.withdrawal_usd === binding.amountUsdCents
      && r.withdrawal_kobo === r.amount_ngn_kobo && r.withdrawal_reference === binding.reference
      && Number.isSafeInteger(r.locked_usd_cents) && r.locked_usd_cents >= binding.amountUsdCents
      && r.status === 'pending' && r.withdrawal_status === 'processing' && meta.dispatch === 'started' && meta.attempt === attempt
      && meta.authorityDigest === withdrawalDigest(binding) && meta.payoutQuote?.quoteId === binding.quoteId && meta.payoutQuote.rateId === r.rate_id;
    if (!reserved) return null;
    // Work out the naira amount again from the saved rate instead of trusting the figure in the ledger.
    const age = Date.now() - time(r.fetched_at), rate = Number(r.usd_to_ngn);
    if (r.rate_source !== 'exchangerate_api' || !(age >= 0 && age < 24 * 60 * 60 * 1000) || !Number.isFinite(rate) || rate <= 0) return null;
    try {
      const scaled = BigInt(rate.toFixed(6).replace('.', '')), grossKobo = Number((BigInt(binding.amountUsdCents) * scaled + 500000n) / 1000000n);
      const { netKobo, totalFeeKobo } = netWithdrawalQuote(grossKobo), payout = { amountKobo: netKobo, feeKobo: totalFeeKobo, exchangeRateId: r.rate_id as string };
      return netKobo === r.amount_ngn_kobo && netKobo === meta.payoutQuote.netKobo && totalFeeKobo === meta.payoutQuote.totalFeeKobo && payoutWithinBinding(binding, payout) ? payout : null;
    } catch { return null; }
  }
}
