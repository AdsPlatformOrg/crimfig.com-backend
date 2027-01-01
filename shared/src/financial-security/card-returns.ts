import { ProviderRefusedError } from './paystack-adapter';
import type { PaystackProviderBroker, ProviderRefund } from './provider-broker';

/** Read by the gateway from its own connection and worked out again. Null when anything differs from what Billing saved. */
export interface CardReturnTerms { returnId: string; ownerId: string; approvedBy: string; depositReference: string; amountKobo: number }
export interface CardReturnResult { returnId: string; state: 'held' | 'unknown' | 'refused' | 'accepted'; refundId: string | null; refundStatus: string | null }
interface Database { query(text: string, values?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }> }
interface Source { cardReturn(returnId: string, environment: 'test' | 'live'): Promise<CardReturnTerms | null> }
const note = (returnId: string) => `CrimFig card return ${returnId}`;

/** PLAN-0200. Sends unspent money back to the international card that paid it. Each return is asked for once and then only looked up. */
export class CardReturnExecutor {
  constructor(private readonly db: Database, private readonly source: Source, private readonly broker: PaystackProviderBroker, private readonly available: () => Promise<boolean>) {}
  async send(returnId: unknown): Promise<CardReturnResult> {
    if (typeof returnId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(returnId)) throw new Error('Invalid card return');
    const answer = (state: CardReturnResult['state'], refund: ProviderRefund | null = null): CardReturnResult => ({ returnId, state, refundId: refund?.id ?? null, refundStatus: refund?.status ?? null });
    const environment = this.broker.domain();
    const prior = (await this.db.query('SELECT * FROM financial_authority.card_returns WHERE return_id=$1', [returnId])).rows[0];
    if (prior) return this.look(prior, answer);
    const terms = await this.source.cardReturn(returnId, environment);
    if (!terms || !await this.available()) return answer('held');
    const claimed = await this.db.query(`INSERT INTO financial_authority.card_returns(return_id,environment,deposit_reference,amount_kobo,owner_id,approved_by)
      SELECT $1,$2,$3,$4,$5,$6::text WHERE EXISTS(SELECT 1 FROM financial_authority.platform_admins WHERE actor_id=$6 AND active AND observed_at<=clock_timestamp() AND valid_until>clock_timestamp())
      ON CONFLICT DO NOTHING RETURNING return_id`, [returnId, environment, terms.depositReference, terms.amountKobo, terms.ownerId, terms.approvedBy]);
    if (!claimed.rowCount) return answer('held');
    try {
      const refund = await this.broker.refund({ reference: terms.depositReference, amountKobo: terms.amountKobo, note: note(returnId) });
      await this.settle(returnId, 'accepted', refund.id);
      return answer('accepted', refund);
    } catch (error) {
      // Only a clear refusal ends it. After anything else Paystack may have accepted, so it is looked up and never sent again.
      if (!(error instanceof ProviderRefusedError)) return answer('unknown');
      await this.settle(returnId, 'refused', null);
      return answer('refused');
    }
  }
  private settle(returnId: string, state: 'accepted' | 'refused', refundId: string | null) {
    return this.db.query("UPDATE financial_authority.card_returns SET state=$2,provider_refund_id=$3,updated_at=clock_timestamp() WHERE return_id=$1 AND state='claimed'", [returnId, state, refundId]);
  }
  private async look(prior: any, answer: (state: CardReturnResult['state'], refund?: ProviderRefund | null) => CardReturnResult) {
    if (prior.state === 'refused') return answer('refused');
    const refund = prior.provider_refund_id ? await this.broker.readRefund(prior.provider_refund_id) : await this.broker.findRefund(note(prior.return_id), new Date(prior.claimed_at).getTime());
    if (!refund) return answer('unknown');
    if (refund.amountKobo !== prior.amount_kobo) throw new Error('Refund does not match the approved card return');
    if (prior.state === 'claimed') await this.settle(prior.return_id, 'accepted', refund.id);
    return answer('accepted', refund);
  }
}
