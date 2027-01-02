import { pgTable, uuid, text, jsonb, timestamp, integer } from 'drizzle-orm/pg-core';
import { readPlatformAccounts } from './platform_access';
import { users } from './users';

/** Security and review result emails, saved with the change they describe. Auth sends them. No codes or full bank numbers go in `detail`. */
export const securityEmails = pgTable('security_email_outbox', {
  id: uuid('id').primaryKey().defaultRandom(), eventKey: text('event_key').notNull().unique(), kind: text('kind').notNull(),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }), detail: jsonb('detail').notNull().default({}),
  state: text('state').notNull().default('queued'), attempts: integer('attempts').notNull().default(0),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(), leaseToken: uuid('lease_token'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(), sentAt: timestamp('sent_at', { withTimezone: true }),
});
export const withdrawalRefusals = pgTable('billing_withdrawal_refusals', {
  reference: text('reference').primaryKey(), refusedBy: uuid('refused_by').notNull().references(() => users.id),
  reason: text('reason').notNull(), createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
/** PLAN-0196. When each administrator last read the Security page. */
export const adminSecurityReads = pgTable('admin_security_reads', {
  userId: uuid('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }), readAt: timestamp('read_at', { withTimezone: true }).notNull(),
});
export type SecurityEmailKind = 'password_changed' | 'admin_password_changed' | 'admin_access_given' | 'admin_access_removed' | 'two_step_on' | 'two_step_off' | 'two_step_reset' | 'admin_two_step_on' | 'admin_two_step_off' | 'admin_two_step_reset'
  | 'bank_added' | 'bank_removed' | 'withdrawal_received' | 'withdrawal_sent' | 'withdrawal_paid' | 'withdrawal_refused' | 'withdrawal_returned' | 'withdrawal_confirm_again'
  | 'rate_problem' | 'rate_check_failed' | 'rate_set_by_hand' | 'rate_approval_needed' | 'dispute_opened' | 'dispute_closed' | 'withdrawals_held' | 'withdrawals_released' | 'card_return_received' | 'card_return_needed' | 'card_return_sent' | 'card_return_failed' | 'card_return_refused'
  | 'reward_ready' | 'reward_change_needed' | 'reward_pots_low' | 'reward_refills_changed'
  | 'computer_waiting' | 'computer_refused' | 'computer_expired' | 'computer_failed'
  | 'approval_needed' | 'approval_reminder' | 'withdrawal_checks_stopped'
  | 'review_requested' | 'campaign_approved' | 'campaign_rejected' | 'new_ads_reviewed' | 'website_approved' | 'website_rejected' | 'website_proof_lost' | 'political_ads_notice'
  | 'deletion_received' | 'deletion_refused' | 'deletion_due' | 'deletion_done' | 'deletion_recorded'
  // Auth adds the link when it sends these, so no token is ever saved.
  | 'confirm_email' | 'deletion_confirm';
/** Call inside the transaction that makes the change. The same event key is only ever sent once. */
export async function queueSecurityEmail(tx: { insert: (table: any) => any }, email: { key: string; kind: SecurityEmailKind; userId: string | null; detail?: Record<string, string | number> }) {
  await tx.insert(securityEmails).values({ eventKey: email.key, kind: email.kind, userId: email.userId, detail: email.detail ?? {} }).onConflictDoNothing();
}
/** Tells everyone who can review ads that a submission is waiting. Each person gets one email for each submission. */
export async function queueReviewRequest(tx: { insert: (table: any) => any; execute: (query: any) => Promise<any> }, submission: { id: string; campaignId: string; title: string; newAds?: number }) {
  const people = new Set<string>();
  for (const role of ['super_admin', 'ads_admin', 'ads_manager', 'ads_reviewer']) for (const id of await readPlatformAccounts(tx, role, 'ads')) people.add(id);
  for (const userId of people) await queueSecurityEmail(tx, { key: `review-requested:${submission.id}:${userId}`, kind: 'review_requested', userId,
    detail: { submissionId: submission.id, campaignId: submission.campaignId, title: submission.title, newAds: submission.newAds ?? 0 } });
}
/** Admins who may approve withdrawals, apart from the given account. */
export async function withdrawalApproverIds(tx: { execute: (query: any) => Promise<any> }, exceptUserId: string | null): Promise<string[]> {
  return (await readPlatformAccounts(tx, 'super_admin', 'auth_finance')).filter(id => id !== exceptUserId);
}
