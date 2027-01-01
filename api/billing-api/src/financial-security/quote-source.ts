import { createHash } from 'crypto';
import { Pool, PoolClient } from 'pg';
import { CardReturnTerms, IndependentQuoteSource, OwnerAvailability, PayoutTerms, payoutWithinBinding, payoutRange, WithdrawalBinding, WithdrawalRequestInput, FINANCIAL_SECURITY_POLICY as policy, withdrawalDigest } from '@crimfig/shared';
import { crimfigRateFromSql, RATE_LIFETIME_MS, withdrawalRate } from '../modules/exchange-rate/crimfig-rate';
import { cardReturnAmount, priceWithdrawal, PRICING_RULES, samePrice, WalletSources } from '../modules/withdrawals/wallet-sources';
import { ledgerRows, ownerMoney, pricedAt, WAITING_WITHDRAWALS } from './money-facts';

const uuid = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(v);
const time = (v: unknown) => new Date(v as string).getTime();
const bankWaitOver = (version: unknown) => Date.now() - time(version) >= policy.destinationCooldownMs;
const identityReady = (r: any) => r.active === true && !!r.person_id && Number.isFinite(time(r.recovery_cleared_at)) && time(r.recovery_cleared_at) <= Date.now();

const RATE = 'id,source::text AS source,usd_to_ngn::text AS usd_to_ngn,buy_rate::text AS buy_rate,sell_rate::text AS sell_rate,refused_reason,provider_updated_at,raw_main_response,fetched_at';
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
  /** The rate for withdrawals now, worked out as Billing does. Null before the first good rate and after 5 days without a new one. */
  private async currentRate(db: PoolClient) {
    const newest = async (allowed: string) => (await db.query(`SELECT ${RATE} FROM billing_exchange_rates WHERE source::text IN ('monierate','manual') AND (${allowed}) ORDER BY fetched_at DESC LIMIT 1`)).rows[0];
    return withdrawalRate(crimfigRateFromSql(await newest('refused_reason IS NULL')), crimfigRateFromSql(await newest("refused_reason IS NULL OR refused_reason='sudden_change'"), true));
  }
  /** The rate a quote names. Any but the current one must be a good rate from the last day, or a lower one, so Billing cannot pick an old high rate. */
  private async rate(db: PoolClient, id: unknown) {
    const current = await this.currentRate(db);
    if (!current || !uuid(id) || current.rateId === id) return current && uuid(id) ? current : null;
    const row = (await db.query(`SELECT ${RATE} FROM billing_exchange_rates WHERE id=$1`, [id])).rows[0], named = crimfigRateFromSql(row, true);
    if (!named || named.rateId !== id) return null;
    const age = Date.now() - named.fetchedAt.getTime();
    return named.sellMicros <= current.sellMicros || (row.refused_reason === null && age >= -60_000 && age < RATE_LIFETIME_MS) ? named : null;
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
      if (!money || money.held || money.clearedUsdCents < input.amountUsdCents
        || (money.thisPendingUsdCents ? money.thisPendingUsdCents !== input.amountUsdCents : money.balanceUsdCents < input.amountUsdCents)) throw new Error('Not enough available money');
      // Work out the split and the naira again instead of trusting the figures in the quote.
      const rate = await this.rate(db, q.rateId), at = pricedAt({ payoutQuote: q }, Date.now());
      const priced = rate && at !== null && q.pricing === PRICING_RULES ? priceWithdrawal(money.sources, input.amountUsdCents, at, rate.sellMicros) : null;
      if (!priced || !samePrice(priced, q)) throw new Error('Withdrawal quote does not match the wallet');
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
        ({ availableUsdCents, canRequest: reason === null, reason, readyAt: readyAt === null ? null : new Date(readyAt).toISOString(),
          waiting: (money?.sources.waiting(Date.now()) ?? []).map(w => ({ amountUsdCents: w.amountUsdCents, readyAt: new Date(w.readyAt).toISOString() })),
          cardDeposits: (money?.sources.cardDeposits() ?? []).map(d => ({ depositId: d.id, amountUsdCents: d.left, canReturn: !money!.held && d.acceptedTerms && cardReturnAmount(d, 0) !== null })) });
      if (user?.status !== 'ACTIVE') return answer('account_not_active');
      if (!user.is_email_verified) return answer('email_not_verified');
      if (money?.held) return answer('contact_support');
      if (!await this.currentRate(db)) return answer('temporarily_unavailable');
      const banks = (await db.query('SELECT updated_at FROM billing_bank_accounts WHERE user_id=$1 AND is_verified AND recipient_code IS NOT NULL', [userId])).rows;
      if (!banks.length || !user.person_id) return answer('bank_account_needed');
      if (!user.active) return answer('contact_support');
      const readyAt = Math.max(time(user.recovery_cleared_at), Math.min(...banks.map(b => time(b.updated_at))) + policy.destinationCooldownMs);
      if (readyAt > Date.now()) return answer('waiting_period', readyAt);
      return answer(availableUsdCents < policy.minimumWithdrawalUsdCents ? 'below_minimum' : null);
    });
  }
  /** One approved card return, worked out again from the deposit itself. */
  async cardReturn(returnId: string, environment: 'test' | 'live'): Promise<CardReturnTerms | null> {
    if (!uuid(returnId)) return null;
    return this.read(async db => {
      const r = (await db.query(`SELECT c.*,t.status::text AS entry_status,t.type::text AS entry_type,t.amount_usd_cents AS entry_cents,t.metadata,u.status AS user_status,
        EXISTS(SELECT 1 FROM auth_financial_identities a JOIN auth_financial_identities o ON o.person_id=a.person_id WHERE a.user_id=c.decided_by AND o.user_id=c.user_id) AS same_person,
        (SELECT coalesce(sum(p.fee_ngn_kobo),0) FROM billing_card_returns p WHERE p.deposit_id=c.deposit_id AND p.status='completed')::text AS fee_taken
        FROM billing_card_returns c JOIN billing_transactions t ON t.id=c.transaction_id AND t.user_id=c.user_id JOIN users u ON u.id=c.user_id WHERE c.id=$1`, [returnId])).rows[0];
      if (!r || r.status !== 'sending' || !r.decided_by || r.decided_by === r.user_id || r.same_person || r.user_status !== 'ACTIVE' || r.entry_status !== 'pending' || r.entry_type !== 'reversal' || r.entry_cents !== r.amount_usd_cents) return null;
      const now = await ownerMoney(db, r.user_id, environment), deposit = new WalletSources(await ledgerRows(db, r.user_id, environment), r.transaction_id).deposits.find(d => d.id === r.deposit_id);
      if (!now || now.held || now.lockedUsdCents < r.amount_usd_cents || !deposit?.acceptedTerms || deposit.reference !== r.deposit_reference) return null;
      const amount = cardReturnAmount(deposit, Number(r.fee_taken));
      if (amount?.amountUsdCents !== r.amount_usd_cents || amount?.returnKobo !== r.amount_ngn_kobo || amount?.feeKobo !== r.fee_ngn_kobo) return null;
      return { returnId, ownerId: r.user_id, approvedBy: r.decided_by, depositReference: deposit.reference, amountKobo: amount!.returnKobo };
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
        availableUsdCents: money && !money.held ? Math.min(money.clearedUsdCents, money.balanceUsdCents + money.thisPendingUsdCents) : 0 };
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
    return this.read(async db => {
    const { rows } = await db.query(`SELECT t.metadata,t.amount_usd_cents,t.amount_ngn_kobo,t.user_id,t.status,
      w.status AS withdrawal_status,w.user_id AS withdrawal_owner,w.amount_usd_cents AS withdrawal_usd,
      w.amount_ngn_kobo AS withdrawal_kobo,w.paystack_transfer_reference AS withdrawal_reference,
      wallet.locked_usd_cents,b.recipient_code,b.is_verified,b.updated_at AS bank_version,b.id AS bank_id,
      i.person_id,i.active,i.recovery_cleared_at,u.status AS user_status,u.is_email_verified,t.exchange_rate_id AS rate_id
      FROM billing_transactions t JOIN billing_withdrawal_requests w ON w.transaction_id=t.id
      JOIN billing_bank_accounts b ON b.id=w.bank_account_id AND b.user_id=t.user_id
      JOIN users u ON u.id=t.user_id JOIN auth_financial_identities i ON i.user_id=u.id
      JOIN billing_wallets wallet ON wallet.user_id=t.user_id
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
    // Work out the sources, the rate and the naira again instead of trusting the figures in the ledger.
    const rate = await this.rate(db, r.rate_id), money = await ownerMoney(db, binding.ownerId, binding.environment, binding.reference), at = pricedAt(meta, Date.now());
    if (!rate || !money || money.held || at === null || meta.payoutQuote.pricing !== PRICING_RULES) return null;
    try {
      const priced = priceWithdrawal(money.sources, binding.amountUsdCents, at, rate.sellMicros);
      if (!priced || !samePrice(priced, meta.payoutQuote) || priced.netKobo !== r.amount_ngn_kobo) return null;
      const payout = { amountKobo: priced.netKobo, feeKobo: priced.totalFeeKobo, exchangeRateId: r.rate_id as string };
      return payoutWithinBinding(binding, payout) ? payout : null;
    } catch { return null; }
    });
  }
}
