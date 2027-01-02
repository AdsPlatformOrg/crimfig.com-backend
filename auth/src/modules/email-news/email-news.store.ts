import { randomUUID } from 'crypto';
import { sql } from 'drizzle-orm';
import { deletionChange, DeletionStepError, type DeletionJob } from '@crimfig/database/schema';
import { config } from '../../config/config';
import { deleteFromMailchimp, MailchimpError, mailchimpReady, readUnsubscribed, sendNewsChoice } from './mailchimp';

/** What the person saw, in English. Change these with the screens (frontend `auth-copy.ts` and `EmailNewsSetting.tsx`). */
export const NEWS_WORDS = {
  signup: 'Get CRIMFIG news and tips by email? We send it through Mailchimp, in the United States.',
  settings: 'CRIMFIG news by email. We send it through Mailchimp, in the United States.',
  mailchimp: 'Unsubscribed in Mailchimp',
} as const;
export type NewsSource = keyof typeof NEWS_WORDS;
const rows = (result: any): any[] => result.rows ?? result;

/** Saves a choice and its history together. Choosing the same thing again changes nothing. */
export async function saveEmailNewsChoice(db: any, userId: string, wants: boolean, source: NewsSource, happenedAt?: Date): Promise<boolean> {
  return db.transaction(async (tx: any) => {
    await tx.execute(sql`SET LOCAL lock_timeout='5s'`);
    const [user] = rows(await tx.execute(sql`SELECT status FROM users WHERE id=${userId}::uuid FOR UPDATE`));
    if (!user || user.status === 'DELETED') return false;
    const fromMailchimp = source === 'mailchimp';
    // An unsubscribe that is older than the person's latest choice no longer counts. A request already on its way finishes before the next one starts.
    const changed = rows(await tx.execute(sql`INSERT INTO email_news_choices AS c(user_id,wants,sync_needed) VALUES(${userId}::uuid,${wants},${!fromMailchimp && wants})
      ON CONFLICT (user_id) DO UPDATE SET wants=excluded.wants,changed_at=clock_timestamp(),sync_needed=${!fromMailchimp},attempts=0,last_error_code=NULL,
        next_attempt_at=CASE WHEN c.lease_token IS NULL THEN clock_timestamp() ELSE clock_timestamp()+interval '30 seconds' END,lease_token=NULL
      WHERE c.wants<>excluded.wants AND (${happenedAt?.toISOString() ?? null}::timestamptz IS NULL OR c.changed_at<=${happenedAt?.toISOString() ?? null}::timestamptz+interval '1 second') RETURNING user_id`));
    if (!changed.length) return false;
    await tx.execute(sql`INSERT INTO email_news_history(user_id,wants,source,words) VALUES(${userId}::uuid,${wants},${source},${NEWS_WORDS[source]})`);
    return true;
  });
}

export async function readEmailNewsChoice(db: any, userId: string): Promise<{ wants: boolean; emailConfirmed: boolean } | null> {
  const [row] = rows(await db.execute(sql`SELECT COALESCE(c.wants,false) AS wants,u.is_email_verified AS confirmed FROM users u LEFT JOIN email_news_choices c ON c.user_id=u.id WHERE u.id=${userId}::uuid AND u.status<>'DELETED'`));
  return row ? { wants: row.wants, emailConfirmed: row.confirmed } : null;
}

/** Copies waiting changes to Mailchimp. Several Auth instances can run it: each row is leased to one at a time. */
export async function sendWaitingChoices(db: any): Promise<number> {
  if (!mailchimpReady()) return 0;
  const lease = randomUUID(), only = config.MAILCHIMP.ONLY_EMAIL ?? null;
  const due = rows(await db.execute(sql`WITH due AS (SELECT c.user_id,u.email,NULLIF(split_part(TRIM(p.full_name),' ',1),'') AS first_name,c.in_mailchimp AS was_sent
      FROM email_news_choices c JOIN users u ON u.id=c.user_id LEFT JOIN individual_profiles p ON p.user_id=u.id
      WHERE c.sync_needed AND c.next_attempt_at<=clock_timestamp() AND u.status<>'DELETED' AND (NOT c.wants OR (u.status='ACTIVE' AND u.is_email_verified))
        AND (${only}::text IS NULL OR lower(u.email)=${only}::text)
      ORDER BY c.next_attempt_at LIMIT 10 FOR UPDATE OF c SKIP LOCKED)
    UPDATE email_news_choices c SET lease_token=${lease}::uuid,attempts=c.attempts+1,in_mailchimp=c.in_mailchimp OR c.wants,
      next_attempt_at=clock_timestamp()+interval '2 minutes'*power(2,least(c.attempts,7))
      FROM due WHERE c.user_id=due.user_id RETURNING c.user_id,c.wants,due.email,due.first_name,due.was_sent`));
  await Promise.all(due.map(async row => {
    let code: string | null = null;
    // Someone who was never sent to Mailchimp has nothing to remove there.
    if (row.wants || row.was_sent) try { await sendNewsChoice(row.email, row.wants, row.first_name); }
    catch (error) { code = error instanceof MailchimpError ? error.code : 'NEWS_SEND_FAILED'; }
    await db.execute(sql`UPDATE email_news_choices SET lease_token=NULL,last_error_code=${code}::text,sync_needed=${code !== null},attempts=CASE WHEN ${code}::text IS NULL THEN 0 ELSE attempts END
      WHERE user_id=${row.user_id}::uuid AND lease_token=${lease}::uuid`);
  }));
  return due.length;
}

/** A Mailchimp unsubscribe. Returns false when it matches nobody or changes nothing. */
export async function unsubscribedInMailchimp(db: any, email: string, happenedAt?: Date): Promise<boolean> {
  const [user] = rows(await db.execute(sql`SELECT u.id FROM users u JOIN email_news_choices c ON c.user_id=u.id WHERE lower(u.email)=${email.trim().toLowerCase()} AND c.wants`));
  return user ? saveEmailNewsChoice(db, user.id, false, 'mailchimp', happenedAt) : false;
}

/** Turns the switch off for everyone who unsubscribed in Mailchimp since this time. Safe to repeat and to run on several servers. */
export async function copyUnsubscribes(db: any, since: Date): Promise<number> {
  let changed = 0;
  for (const { email, changedAt } of await readUnsubscribed(since)) if (await unsubscribedInMailchimp(db, email, changedAt)) changed += 1;
  return changed;
}

/** PLAN-0173 step. Mailchimp first, then our own rows, so a failure leaves enough to try again. */
export async function removeFromNews(job: DeletionJob): Promise<void> {
  const person = await deletionChange(job, async tx => rows(await tx.execute(sql`SELECT u.email,c.in_mailchimp,(c.lease_token IS NOT NULL AND c.next_attempt_at>clock_timestamp()) AS busy
    FROM email_news_choices c JOIN users u ON u.id=c.user_id WHERE c.user_id=${job.userId}::uuid`))[0]);
  if (person?.busy) throw new DeletionStepError('MAILCHIMP_BUSY');
  if (person?.in_mailchimp) {
    if (!mailchimpReady()) throw new DeletionStepError('MAILCHIMP_NOT_SET');
    try { await deleteFromMailchimp(person.email); } catch { throw new DeletionStepError('MAILCHIMP_NOT_CONFIRMED'); }
  }
  await deletionChange(job, async tx => { for (const table of ['email_news_history', 'email_news_choices']) await tx.execute(sql`DELETE FROM ${sql.identifier(table)} WHERE user_id=${job.userId}::uuid`); });
}
