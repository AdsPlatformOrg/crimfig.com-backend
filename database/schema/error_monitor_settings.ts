import { boolean, pgTable, smallint, timestamp, uuid } from 'drizzle-orm/pg-core';

/** One row. Platform Admins change it on the Error monitor page. */
export const errorMonitorSettings = pgTable('error_monitor_settings', {
  id: smallint('id').primaryKey().default(1), emailsOn: boolean('emails_on').notNull().default(false),
  changedBy: uuid('changed_by'), changedAt: timestamp('changed_at', { withTimezone: true }).notNull().defaultNow(),
});
