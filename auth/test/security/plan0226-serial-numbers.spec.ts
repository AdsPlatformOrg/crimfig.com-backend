import { readdirSync, readFileSync } from 'fs';
import { join, relative, resolve } from 'path';
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core';
import * as schema from '@crimfig/database/schema';

const root = resolve(__dirname, '../../..');
const tables = ['users', 'ads_campaigns', 'ads_promoter_websites', 'billing_transactions', 'billing_withdrawal_requests', 'support_tickets', 'audit_logs'];
const files = (folder: string): string[] => readdirSync(join(root, folder), { withFileTypes: true }).flatMap(entry =>
  ['node_modules', 'dist', 'test', '.turbo'].includes(entry.name) ? [] : entry.isDirectory() ? files(join(folder, entry.name)) : [join(folder, entry.name)]);
const code = ['api', 'auth', 'audit', 'shared', 'scripts', 'contracts', 'database/schema', 'database/src'].flatMap(files)
  .filter(file => /\.(ts|cjs|mjs|js|sql|json)$/.test(file) && !/\.spec\.ts$/.test(file))
  .map(file => ({ file: relative(root, join(root, file)).replace(/\\/g, '/'), text: readFileSync(join(root, file), 'utf8') }));

/** serial_no is for a database administrator only. Leaving it out of Drizzle means select() and returning() never read it. */
describe('PLAN-0226 serial numbers stay inside the database', () => {
  test('the seven tables do not have the number in the Drizzle schema', () => {
    const found = Object.values(schema).flatMap(value => value instanceof PgTable ? [getTableConfig(value)] : []).filter(table => tables.includes(table.name));
    expect(found.map(table => table.name).sort()).toEqual([...tables].sort());
    for (const table of found) expect(table.columns.map(column => column.name)).not.toContain('serial_no');
  });

  test('no service, script or API contract mentions the number', () => {
    expect(code.length).toBeGreaterThan(300);
    expect(code.filter(({ text }) => /serial_?no\b/i.test(text)).map(({ file }) => file)).toEqual([]);
  });

  test('raw queries that read whole rows from these tables are only the known ones, which keep the row inside the service', () => {
    const list = tables.join('|'), found: string[] = [];
    for (const { file, text } of code) {
      const names = new Set<string>();
      // SELECT * FROM table, and INSERT, UPDATE or DELETE ... RETURNING *
      for (const match of text.matchAll(new RegExp(`select\\s+\\*[^\`;]{0,80}?\\sfrom\\s+"?(${list})\\b`, 'gi'))) names.add(match[1]);
      for (const match of text.matchAll(new RegExp(`(?:into|update|delete\\s+from)\\s+"?(${list})\\b[^\`;]*?returning\\s+(?:\\w+\\.)?\\*`, 'gi'))) names.add(match[1]);
      // alias.*, to_jsonb(alias) and similar, where the alias stands for one of the tables in the same query
      for (const query of text.split('`')) for (const match of query.matchAll(new RegExp(`(?:from|join|update)\\s+"?(${list})"?\\s+(?:as\\s+)?(\\w+)`, 'gi'))) {
        if (new RegExp(`\\b${match[2]}\\.\\*|(?:to_jsonb?|row_to_json|jsonb?_agg)\\(\\s*${match[2]}\\s*\\)`, 'i').test(query)) names.add(match[1]);
      }
      for (const name of names) found.push(`${file} ${name}`);
    }
    expect(found.sort()).toEqual([
      // Works out totals in SQL and returns named values only.
      'api/ads-api/src/modules/advertiser-milestones/milestone-evidence.ts ads_campaigns',
      'api/ads-api/src/modules/advertiser-milestones/milestone-evidence.ts billing_transactions',
      'api/ads-api/src/modules/advertiser-milestones/milestone-evidence.ts users',
      // Compares a receipt with its event. The receipt is not returned, saved or signed.
      'api/billing-api/src/modules/rewards/reward-program.service.ts billing_transactions',
    ]);
  });
});
