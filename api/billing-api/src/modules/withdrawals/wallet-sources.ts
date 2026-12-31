import { rateMicros, rateText } from '../exchange-rate/crimfig-rate';
import { netWithdrawalQuote } from './withdrawal-fees';

/**
 * PLAN-0200 rules 3 to 5. Works out which deposits and earnings a wallet's money came from by replaying its own ledger rows.
 * Billing and the separate gateway both use this file, so they cannot disagree about what may be withdrawn or at which rate. No I/O here.
 */
export const DEPOSIT_WAIT_MS = 7 * 24 * 60 * 60_000;
/** Withdrawals priced under these rules carry this mark. An older one must be confirmed again. */
export const PRICING_RULES = 'crimfig-rate-v1';

export interface LedgerRow {
  id: string; type: string; status: string; provider: string | null; reference: string | null; cents: number; kobo: number | null; rate: string | null;
  metadata: any; order: number | null; returnOrder: number | null; createdAt: number; updatedAt: number;
  /** From the signed Paystack notice for this environment, for a deposit. */
  proof: { paidAt: number; channel: string | null; country: string | null; feeKobo: number | null } | null;
}
export interface Deposit {
  id: string; reference: string; left: number; credited: number; paidKobo: number; rate: bigint; at: number; readyAt: number;
  proven: boolean; local: boolean; feeKobo: number | null; acceptedTerms: boolean;
}
/** `deposit` null means publisher earnings. */
export interface Part { depositId: string | null; amountUsdCents: number }
type Taken = { from: Deposit | 'earnings' | 'other'; cents: number }[];
const BANK_CHANNELS = ['bank', 'bank_transfer', 'dedicated_nuban', 'ussd'];
const returned = (row: LedgerRow) => ['failed', 'reversed', 'refunded'].includes(row.status);
const takesAtOnce = (row: LedgerRow) => row.type === 'wallet_withdraw' || row.type === 'reversal';

export class WalletSources {
  readonly deposits: Deposit[] = [];
  earnings = 0;
  /** Rewards, rebates and refunds. They can be spent on ads but not withdrawn. */
  other = 0;
  private readonly holds = new Map<string, Taken>();
  private readonly taken = new Map<string, Taken>();

  /** `before` stops just before that row, to see the money as it was when a withdrawal was made. */
  constructor(rows: LedgerRow[], before?: string) {
    const steps = rows.flatMap(row => {
      if (row.status === 'pending' && !takesAtOnce(row)) return [];
      // A row that no longer counts, or an old one whose money went out and came back before the order was recorded.
      if (returned(row) && (!takesAtOnce(row) || row.returnOrder === null)) return [];
      const credit = !takesAtOnce(row) && !['ads_spend', 'internal_debit', 'subscription_charge', 'subscription_renewal', 'one_time_payment'].includes(row.type);
      const time = ['wallet_fund', 'ads_earning'].includes(row.type) ? row.updatedAt : row.createdAt;
      const start = { row, back: false, order: row.order, time, credit };
      return returned(row) ? [start, { row, back: true, order: row.returnOrder, time: row.updatedAt, credit: true }] : [start];
    }).sort((a, b) => a.order === null || b.order === null
      ? Number(a.order !== null) - Number(b.order !== null) || a.time - b.time || Number(b.credit) - Number(a.credit) || (a.row.id < b.row.id ? -1 : 1)
      : a.order - b.order);
    for (const { row, back } of steps) {
      // Clearing an earning takes back an old debt first, in the same transaction, so earnings may be below zero for one step.
      if (row.type !== 'ads_earning') this.settleDebt();
      if (row.id === before && !back) return;
      if (back) this.putBack(row.id); else this.apply(row);
    }
    this.settleDebt();
  }
  private settleDebt() { if (this.earnings < 0) { const debt = -this.earnings; this.earnings = 0; this.spend(debt); } }
  private take(from: Taken[number]['from'], cents: number, into: Taken) {
    const have = from === 'earnings' ? Math.max(0, this.earnings) : from === 'other' ? this.other : from.left, used = Math.min(have, cents);
    if (used <= 0) return 0;
    if (from === 'earnings') this.earnings -= used; else if (from === 'other') this.other -= used; else from.left -= used;
    into.push({ from, cents: used }); return used;
  }
  private takeFrom(sources: Taken[number]['from'][], cents: number): Taken {
    const into: Taken = [];
    for (const source of sources) cents -= this.take(source, cents, into);
    // Some old credits have no ledger row. What they paid for is not taken from anything else.
    return into;
  }
  private spend(cents: number, otherFirst = false) {
    return this.takeFrom(otherFirst ? ['other', ...this.deposits, 'earnings'] : [...this.deposits, 'earnings', 'other'], cents);
  }
  private give(parts: Taken) { for (const { from, cents } of parts) if (from === 'earnings') this.earnings += cents; else if (from === 'other') this.other += cents; else from.left += cents; }
  private putBack(id: string) { this.give(this.taken.get(id) ?? []); this.taken.delete(id); }

  private apply(row: LedgerRow) {
    const kind = row.metadata?.kind, escrow = typeof row.metadata?.escrowId === 'string' ? row.metadata.escrowId as string : null;
    switch (row.type) {
      case 'wallet_fund': this.addDeposit(row); break;
      case 'ads_earning': this.earnings += row.cents; break;
      case 'internal_credit': {
        const hold = kind === 'campaign_escrow' && escrow ? this.holds.get(escrow) : undefined;
        const back = hold ? this.fromHold(hold, row.cents) : [];
        this.give(back); this.other += row.cents - total(back); break;
      }
      case 'internal_debit':
        if (kind === 'funded_ad_recovery') { this.earnings -= row.cents; break; }
        if (kind === 'campaign_escrow' && escrow) this.holds.set(escrow, [...(this.holds.get(escrow) ?? []), ...this.spend(row.cents)]);
        else this.spend(row.cents, kind === 'funded_ad_event_restore');
        break;
      case 'ads_spend': {
        const hold = escrow ? this.holds.get(escrow) : undefined;
        if (hold) this.fromHold(hold, row.cents); else this.spend(row.cents);
        break;
      }
      // Card payments for a subscription never touch the wallet.
      case 'subscription_charge': case 'subscription_renewal': case 'one_time_payment': if (row.provider === 'internal') this.spend(row.cents); break;
      case 'reversal': {
        const deposit = this.deposits.find(d => d.id === row.metadata?.depositId);
        this.taken.set(row.id, this.takeFrom(deposit ? [deposit] : [...this.deposits, 'other'], row.cents)); break;
      }
      case 'wallet_withdraw': this.taken.set(row.id, this.savedParts(row) ?? this.oldWithdrawal(row)); break;
      default: this.other += row.cents;
    }
  }
  private fromHold(hold: Taken, cents: number): Taken {
    const out: Taken = [];
    while (cents > 0 && hold.length) {
      const used = Math.min(hold[0].cents, cents); out.push({ from: hold[0].from, cents: used });
      cents -= used; hold[0].cents -= used; if (!hold[0].cents) hold.shift();
    }
    return out;
  }
  private addDeposit(row: LedgerRow) {
    let rate = 0n;
    try { rate = rateMicros(row.rate ?? (row.kobo! / row.cents).toFixed(6)); } catch { /* A deposit without a rate cannot be priced, so it cannot be withdrawn. */ }
    const at = row.proof?.paidAt ?? row.updatedAt, { channel, country } = row.proof ?? { channel: null, country: null };
    this.deposits.push({ id: row.id, reference: row.reference ?? '', left: row.cents, credited: row.cents, paidKobo: row.kobo ?? 0, rate, at, readyAt: at + DEPOSIT_WAIT_MS,
      proven: !!row.proof && rate > 0n, local: country === 'NG' || (channel !== null && BANK_CHANNELS.includes(channel)), feeKobo: row.proof?.feeKobo ?? null,
      acceptedTerms: typeof row.metadata?.cardReturnTerms === 'string' });
  }
  /** Uses the split saved when the money was set aside, so a later change never rewrites an earlier withdrawal. */
  private savedParts(row: LedgerRow): Taken | null {
    const parts = row.metadata?.payoutQuote?.split;
    if (!Array.isArray(parts)) return null;
    const into: Taken = [];
    for (const part of parts) {
      const from = part?.depositId === null ? 'earnings' as const : this.deposits.find(d => d.id === part?.depositId);
      if (!from || !Number.isSafeInteger(part.amountUsdCents) || part.amountUsdCents <= 0 || this.take(from, part.amountUsdCents, into) !== part.amountUsdCents) { this.give(into); return null; }
    }
    if (total(into) !== row.cents) { this.give(into); return null; }
    return into;
  }
  /** Before PLAN-0200 there was no wait and no split. */
  private oldWithdrawal(row: LedgerRow) {
    const usable = this.usable(row.createdAt), rest = this.deposits.filter(d => !usable.includes(d));
    return this.takeFrom(['earnings', ...usable, ...rest.filter(d => d.proven), ...rest.filter(d => !d.proven), 'other'], row.cents);
  }
  private usable(at: number) { return this.deposits.filter(d => d.proven && d.local && d.readyAt <= at); }

  withdrawable(at: number) { return Math.max(0, this.earnings) + this.usable(at).reduce((sum, d) => sum + d.left, 0); }
  /** Earnings first, then the oldest deposit that has finished its wait. Null when there is not enough. */
  split(cents: number, at: number): Part[] | null {
    if (!Number.isSafeInteger(cents) || cents <= 0) return null;
    const parts: Part[] = []; let left = cents;
    for (const [depositId, have] of [[null, Math.max(0, this.earnings)], ...this.usable(at).map(d => [d.id, d.left])] as [string | null, number][]) {
      const used = Math.min(have, left); if (used <= 0) continue;
      parts.push({ depositId, amountUsdCents: used }); left -= used;
    }
    return left ? null : parts;
  }
  waiting(at: number) { return this.deposits.filter(d => d.proven && d.local && d.left > 0 && d.readyAt > at).map(d => ({ amountUsdCents: d.left, readyAt: d.readyAt })); }
  cardDeposits() { return this.deposits.filter(d => d.proven && !d.local && d.left > 0); }
}
const total = (parts: Taken) => parts.reduce((sum, part) => sum + part.cents, 0);

export interface PricedPart extends Part { rate: string }
/** An unspent deposit is paid at the lower of its own rate and today's sell rate. Earnings use today's sell rate. Rounded once. */
export function pricePayout(parts: Part[], deposits: Deposit[], sellMicros: bigint): { grossKobo: number; split: PricedPart[] } {
  let sum = 0n;
  const split = parts.map(part => {
    const own = part.depositId === null ? sellMicros : deposits.find(d => d.id === part.depositId)?.rate;
    if (!own || own <= 0n || !Number.isSafeInteger(part.amountUsdCents) || part.amountUsdCents <= 0) throw new Error('Withdrawal source unavailable');
    const rate = own < sellMicros ? own : sellMicros; sum += BigInt(part.amountUsdCents) * rate;
    return { ...part, rate: rateText(rate) };
  });
  return { grossKobo: Number((sum + 500_000n) / 1_000_000n), split };
}
/** The split, the naira and the charges for one withdrawal. Null when that much cannot be withdrawn. Throws when no exact payout exists. */
export function priceWithdrawal(sources: WalletSources, cents: number, at: number, sellMicros: bigint) {
  const parts = sources.split(cents, at);
  if (!parts) return null;
  const { grossKobo, split } = pricePayout(parts, sources.deposits, sellMicros);
  return { ...netWithdrawalQuote(grossKobo), split };
}
export const samePrice = (a: { netKobo: number; totalFeeKobo: number; grossKobo: number; split: PricedPart[] }, b: any) => a.netKobo === b?.netKobo && a.totalFeeKobo === b.totalFeeKobo && a.grossKobo === b.grossKobo
  && Array.isArray(b.split) && a.split.length === b.split.length && a.split.every((part, i) => part.depositId === b.split[i]?.depositId && part.amountUsdCents === b.split[i].amountUsdCents && part.rate === b.split[i].rate);
/** Unspent money from an international card: its share of the naira paid, less the Paystack fee we paid. The fee is taken once. */
export function cardReturnAmount(deposit: Deposit, feeAlreadyTakenKobo: number): { amountUsdCents: number; returnKobo: number; feeKobo: number } | null {
  if (!deposit.proven || deposit.local || deposit.left <= 0 || deposit.feeKobo === null || deposit.paidKobo <= 0) return null;
  const share = Number(BigInt(deposit.paidKobo) * BigInt(deposit.left) / BigInt(deposit.credited)), feeKobo = Math.max(0, deposit.feeKobo - feeAlreadyTakenKobo), returnKobo = share - feeKobo;
  return returnKobo > 0 ? { amountUsdCents: deposit.left, returnKobo, feeKobo } : null;
}
