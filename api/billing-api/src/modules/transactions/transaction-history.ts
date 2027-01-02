import { BadRequestException } from '@nestjs/common';
import { billingTransactions, transactionStatusEnum, transactionTypeEnum } from '@crimfig/database/schema';

type Type = (typeof transactionTypeEnum.enumValues)[number];
type Status = (typeof transactionStatusEnum.enumValues)[number];
export type TransactionFilters = { types: Type[]; status?: Status; from?: string; until?: string };
type Row = Pick<typeof billingTransactions.$inferSelect,
  'type' | 'status' | 'provider' | 'reference' | 'amountUsdCents' | 'amountNgnKobo' | 'exchangeRateNumeric' | 'createdAt'>;

/** One file holds at most this many rows. */
export const EXPORT_LIMIT = 10_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

function day(value: unknown): string | undefined {
  if (value === undefined || value === '') return undefined;
  const time = typeof value === 'string' && DAY.test(value) ? Date.parse(`${value}T00:00:00Z`) : NaN;
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== value) throw new BadRequestException('Use dates like 2026-12-31.');
  return value as string;
}

/** `type` can hold several types with commas. `from` and `to` are Lagos days, and both are included. */
export function transactionFilters(query: { type?: unknown; status?: unknown; from?: unknown; to?: unknown }): TransactionFilters {
  const { type, status } = query;
  const types = type === undefined || type === '' ? [] : typeof type === 'string' ? type.split(',') : [''];
  if (types.some(item => !(transactionTypeEnum.enumValues as readonly string[]).includes(item))) throw new BadRequestException('Unknown transaction type.');
  if (status !== undefined && status !== '' && !(transactionStatusEnum.enumValues as readonly unknown[]).includes(status)) throw new BadRequestException('Unknown transaction status.');
  const from = day(query.from), to = day(query.to);
  if (from && to && from > to) throw new BadRequestException('The first date must not be after the last date.');
  const until = to && new Date(Date.parse(`${to}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  return { types: types as Type[], ...(status ? { status: status as Status } : {}), ...(from ? { from } : {}), ...(until ? { until } : {}) };
}

/** A file covers at most 12 months, so it needs a first date. Without a last date it ends today, in Lagos. */
export function checkExportDates({ from, until }: TransactionFilters, now = new Date()) {
  const end = until ?? new Date(now.getTime() + 90_000_000).toISOString().slice(0, 10);
  const limit = from && new Date(Date.UTC(Number(from.slice(0, 4)) + 1, Number(from.slice(5, 7)) - 1, Number(from.slice(8)))).toISOString().slice(0, 10);
  if (!limit || end > limit) throw new BadRequestException({ code: 'EXPORT_DATES', message: 'Choose dates first. One file holds up to 12 months.' });
}

export function pageNumber(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined || value === '') return fallback;
  const number = typeof value === 'string' && /^\d{1,9}$/.test(value) ? Number(value) : NaN;
  if (!(number >= min)) throw new BadRequestException('Invalid page.');
  return Math.min(number, max);
}

const LABELS: Record<Type, string> = {
  wallet_fund: 'Money added', wallet_withdraw: 'Withdrawal', subscription_charge: 'Subscription', subscription_renewal: 'Subscription renewal',
  one_time_payment: 'Payment', ads_spend: 'Ad spend', ads_earning: 'Ad earnings', rewards_credit: 'Points redeemed',
  internal_debit: 'Charge', internal_credit: 'Credit', reversal: 'Card return',
};
const KINDS: Record<string, string> = { funded_ad_rebate: 'Ad spend refunded', funded_ad_recovery: 'Earnings taken back' };

export function transactionLabel(type: Type, metadata: any): string {
  if (metadata?.kind === 'campaign_escrow') return type === 'internal_debit' ? 'Campaign budget set aside' : 'Campaign budget returned';
  return (Object.hasOwn(KINDS, metadata?.kind) ? KINDS[metadata.kind] : undefined) ?? LABELS[type];
}

/**
 * Whether the person's money went up or down. Setting a campaign budget aside is neither: it is still their money until ads spend it.
 * A withdrawal or card return leaves the wallet as soon as it is requested. Money that came back counts as neither.
 */
export function transactionDirection(row: Pick<Row, 'type' | 'status' | 'provider'>, metadata: any): 'in' | 'out' | 'none' {
  const takesAtOnce = row.type === 'wallet_withdraw' || row.type === 'reversal';
  if (row.status !== 'completed' && !(takesAtOnce && row.status === 'pending')) return 'none';
  if (metadata?.kind === 'campaign_escrow') return 'none';
  if (['wallet_fund', 'ads_earning', 'rewards_credit', 'internal_credit'].includes(row.type)) return 'in';
  // A subscription paid by card never touches the wallet.
  if (['subscription_charge', 'subscription_renewal', 'one_time_payment'].includes(row.type) && row.provider !== 'internal') return 'none';
  return 'out';
}

export function transactionMetadata(text: string | null): any {
  try { return (text && JSON.parse(text)) || {}; } catch { return {}; }
}

/** Quotes every text cell, and stops a spreadsheet from running one as a formula. */
const text = (value: string | null | undefined) => {
  const safe = value ?? '';
  return `"${(/^[=+\-@\t\r\n]/.test(safe) ? `'${safe}` : safe).replace(/"/g, '""')}"`;
};
const money = (hundredths: number | null) => hundredths === null ? '' : (hundredths / 100).toFixed(2);
const lagosTime = (value: Date) => new Date(value.getTime() + 3_600_000).toISOString().slice(0, 19).replace('T', ' ');
const DIRECTIONS = { in: 'In', out: 'Out', none: '' };

export function transactionsCsv(rows: (Row & { metadata: string | null })[]): string {
  const lines = rows.map(row => {
    const metadata = transactionMetadata(row.metadata);
    return [lagosTime(row.createdAt), text(transactionLabel(row.type, metadata)), text(typeof metadata.description === 'string' ? metadata.description : ''),
      row.status, DIRECTIONS[transactionDirection(row, metadata)], money(row.amountUsdCents), money(row.amountNgnKobo),
      row.exchangeRateNumeric === null ? '' : Number(row.exchangeRateNumeric), text(row.reference)].join(',');
  });
  // The first character tells Excel that the file is UTF-8.
  return '\uFEFF' + ['Date (Lagos time),Type,Details,Status,In or out,Amount (USD),Amount (NGN),Naira for $1,Reference', ...lines].join('\r\n') + '\r\n';
}
