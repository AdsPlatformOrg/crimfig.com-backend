import { getTableName, isTable } from 'drizzle-orm';
import * as schema from '@crimfig/database/schema';
import { withoutPerson } from '../../../api/billing-api/src/modules/account-deletion/deletion-billing-steps';
import { DELETION_TABLES } from './account-deletion-tables';

describe('PLAN-0173 what deleting an account does to each table', () => {
  const listed = Object.values(DELETION_TABLES).flat();
  test('every table is listed once', () => {
    const tables = Object.values(schema).filter(value => isTable(value)).map(value => getTableName(value as any));
    expect(tables.length).toBeGreaterThan(50);
    expect([...new Set(tables)].filter(name => !listed.includes(name))).toEqual([]);
    expect(new Set(listed).size).toBe(listed.length);
  });
  test('a payment keeps its facts and loses the person', () => {
    expect(JSON.parse(withoutPerson(JSON.stringify({ fundingVersion: 2, expectedEmail: 'a@example.test', initialization: { state: 'ready', checkoutUrl: 'https://x.test' }, list: [{ email: 'b', amount: 5 }] }))!))
      .toEqual({ fundingVersion: 2, initialization: { state: 'ready' }, list: [{ amount: 5 }] });
    expect(withoutPerson('not json')).toBeNull();
  });
});
