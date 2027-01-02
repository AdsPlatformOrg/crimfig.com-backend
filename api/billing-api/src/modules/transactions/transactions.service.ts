import { BadRequestException, Injectable, Inject, NotFoundException } from '@nestjs/common';
import { DATABASE_TOKEN } from '../database/database.module';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '@crimfig/database/schema';
import { billingTransactions } from '@crimfig/database/schema';
import { and, eq, desc, inArray, sql } from 'drizzle-orm';
import { checkExportDates, EXPORT_LIMIT, type TransactionFilters, transactionDirection, transactionLabel, transactionMetadata, transactionsCsv } from './transaction-history';

@Injectable()
export class TransactionsService {
  constructor(
    @Inject(DATABASE_TOKEN)
    private readonly db: NodePgDatabase<typeof schema>,
  ) {}

  /**
   * Get user transaction ledger with pagination and filters
   */
  async getUserTransactions(userId: string, filters: TransactionFilters, limit: number, offset: number) {
    const where = this.owned(userId, filters);

    const rows = await this.db
      .select({
        id: billingTransactions.id,
        type: billingTransactions.type,
        status: billingTransactions.status,
        provider: billingTransactions.provider,
        reference: billingTransactions.reference,
        amountUsdCents: billingTransactions.amountUsdCents,
        amountNgnKobo: billingTransactions.amountNgnKobo,
        exchangeRateId: billingTransactions.exchangeRateId,
        exchangeRateNumeric: billingTransactions.exchangeRateNumeric,
        metadata: billingTransactions.metadata,
        failureReason: billingTransactions.failureReason,
        createdAt: billingTransactions.createdAt,
      })
      .from(billingTransactions)
      .where(where)
      // The ID keeps rows with the same time in one order, so a page never repeats or misses one.
      .orderBy(desc(billingTransactions.createdAt), desc(billingTransactions.id))
      .limit(limit)
      .offset(offset);

    const [countResult] = await this.db
      .select({ count: sql<number>`count(*)` })
      .from(billingTransactions)
      .where(where);

    return {
      items: rows.map((r) => {
        const meta = transactionMetadata(r.metadata);

        return {
          ...r,
          description: meta.description || `${r.type.replace('_', ' ').toUpperCase()}`,
          parsedMetadata: meta,
          label: transactionLabel(r.type, meta),
          direction: transactionDirection(r, meta),
          amountUsd: r.amountUsdCents / 100,
          amountNgn: r.amountNgnKobo ? r.amountNgnKobo / 100 : null,
        };
      }),
      total: Number(countResult?.count || 0),
      limit,
      offset,
    };
  }

  private owned(userId: string, { types, status, from, until }: TransactionFilters) {
    return and(
      eq(billingTransactions.userId, userId),
      types.length ? inArray(billingTransactions.type, types) : undefined,
      status ? eq(billingTransactions.status, status) : undefined,
      from ? sql`${billingTransactions.createdAt} >= (${from}::date::timestamp AT TIME ZONE 'Africa/Lagos')` : undefined,
      until ? sql`${billingTransactions.createdAt} < (${until}::date::timestamp AT TIME ZONE 'Africa/Lagos')` : undefined,
    );
  }

  /** The same list as a CSV file. It refuses a list that is too long, and never sends part of one. */
  async exportUserTransactions(userId: string, filters: TransactionFilters) {
    checkExportDates(filters);
    const rows = await this.db.select({
      type: billingTransactions.type, status: billingTransactions.status, provider: billingTransactions.provider, reference: billingTransactions.reference,
      amountUsdCents: billingTransactions.amountUsdCents, amountNgnKobo: billingTransactions.amountNgnKobo,
      exchangeRateNumeric: billingTransactions.exchangeRateNumeric, metadata: billingTransactions.metadata, createdAt: billingTransactions.createdAt,
    }).from(billingTransactions).where(this.owned(userId, filters))
      .orderBy(desc(billingTransactions.createdAt), desc(billingTransactions.id)).limit(EXPORT_LIMIT + 1);
    if (rows.length > EXPORT_LIMIT) {
      throw new BadRequestException({ code: 'EXPORT_TOO_LONG', message: 'This list is too long for one file. Choose fewer days or one type.' });
    }
    return transactionsCsv(rows);
  }

  /**
   * Get single transaction details
   */
  async getTransactionById(userId: string, transactionId: string) {
    const [tx] = await this.db
      .select()
      .from(billingTransactions)
      .where(and(eq(billingTransactions.id, transactionId), eq(billingTransactions.userId, userId)))
      .limit(1);

    if (!tx) {
      throw new NotFoundException('Transaction not found');
    }

    let meta: any = {};
    try {
      meta = tx.metadata ? JSON.parse(tx.metadata) : {};
    } catch {}

    return {
      ...tx,
      description: meta.description || `${tx.type.replace('_', ' ').toUpperCase()}`,
      parsedMetadata: meta,
      amountUsd: tx.amountUsdCents / 100,
      amountNgn: tx.amountNgnKobo ? tx.amountNgnKobo / 100 : null,
    };
  }
}
