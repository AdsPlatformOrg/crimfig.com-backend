import { sql } from 'drizzle-orm';
import type { Reader } from '../../financial-security/money-facts';

/** Runs the gateway's own money queries inside a Billing transaction, so both read the same facts in the same way. */
export const billingReader = (db: { execute(query: any): Promise<any> }): Reader => ({
  query: async (text, values = []) => ({ rows: (await db.execute(sql.join(text.split(/\$(\d+)/).map((part, i) => i % 2 ? sql`${values[Number(part) - 1]}` : sql.raw(part)), sql.raw('')))).rows }),
});
