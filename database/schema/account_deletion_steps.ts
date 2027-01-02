import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';

/** PLAN-0173. Every step of closing an account, and who does it. `address` runs last, because the outside steps need the address. */
export const DELETION_STEPS = {
  auth: ['sign_in', 'profile', 'support', 'activity', 'newsletter', 'address'],
  billing: ['saved_cards', 'bank_accounts', 'payment_details'],
  ads: ['files', 'campaigns', 'publisher'],
  outside: ['email_sender', 'mailbox'],
} as const;
export type DeletionService = keyof typeof DELETION_STEPS;
export interface DeletionJob { db: any; caseId: string; userId: string }
export type DeletionWork = (job: DeletionJob) => Promise<void>;
/** `code` is shown to admins, so it never holds personal data. */
export class DeletionStepError extends Error { constructor(readonly code: string) { super(code); } }
const rows = (r: any): any[] => r.rows ?? r;

/** One change, with limits. It refuses to touch an account that is not closed. */
export async function deletionChange<T>(job: DeletionJob, work: (tx: any) => Promise<T>): Promise<T> {
  return job.db.transaction(async (tx: any) => {
    await tx.execute(sql`SET LOCAL lock_timeout='5s'`);
    await tx.execute(sql`SET LOCAL statement_timeout='30s'`);
    const [open] = rows(await tx.execute(sql`SELECT 1 FROM account_deletion_cases c JOIN users u ON u.id=c.user_id WHERE c.id=${job.caseId}::uuid AND c.user_id=${job.userId}::uuid AND c.state='deleting' AND u.status='DELETED' FOR UPDATE OF u`));
    if (!open) throw new DeletionStepError('ACCOUNT_NOT_CLOSED');
    return work(tx);
  });
}
/** Takes the steps that are due for one service. Every step can run again, so a crash or a second server does no harm. */
export async function runDeletionSteps(db: any, service: Exclude<DeletionService, 'outside'>, works: Record<string, DeletionWork>): Promise<number> {
  const lease = randomUUID();
  const due = rows(await db.execute(sql`WITH due AS (SELECT s.case_id,s.step FROM account_deletion_steps s JOIN account_deletion_cases c ON c.id=s.case_id
      WHERE c.state='deleting' AND s.service=${service} AND s.state='waiting' AND s.next_attempt_at<=clock_timestamp()
        AND (s.step<>'address' OR (NOT EXISTS(SELECT 1 FROM account_deletion_steps o WHERE o.case_id=s.case_id AND o.step<>s.step AND o.state='waiting')
          AND NOT EXISTS(SELECT 1 FROM security_email_outbox e WHERE e.user_id=c.user_id AND e.state IN ('queued','sending'))))
      ORDER BY s.next_attempt_at LIMIT 10 FOR UPDATE OF s SKIP LOCKED)
    UPDATE account_deletion_steps s SET lease_token=${lease}::uuid,attempts=s.attempts+1,next_attempt_at=clock_timestamp()+interval '2 minutes'*power(2,least(s.attempts,7))
      FROM due,account_deletion_cases c WHERE s.case_id=due.case_id AND s.step=due.step AND c.id=s.case_id RETURNING s.case_id,s.step,c.user_id`));
  for (const row of due) {
    let code: string | null = null;
    try {
      const work = works[row.step];
      if (!work) throw new DeletionStepError('STEP_UNKNOWN');
      await work({ db, caseId: row.case_id, userId: row.user_id });
    } catch (error) { code = error instanceof DeletionStepError ? error.code : 'STEP_FAILED'; }
    await db.execute(code ? sql`UPDATE account_deletion_steps SET last_error_code=${code},lease_token=NULL WHERE case_id=${row.case_id}::uuid AND step=${row.step} AND state='waiting' AND lease_token=${lease}::uuid`
      : sql`UPDATE account_deletion_steps SET state='done',done_at=clock_timestamp(),last_error_code=NULL,lease_token=NULL WHERE case_id=${row.case_id}::uuid AND step=${row.step} AND state='waiting' AND lease_token=${lease}::uuid`);
  }
  return due.length;
}
/** Runs now and then, one at a time. A failure stays saved on the step and is tried again. */
export function startDeletionWorker(run: () => Promise<unknown>, warn: (message: string) => void, everyMs = 60_000): () => void {
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await run(); } catch { warn('Account deletion steps could not be read; they stay saved and are tried again'); } finally { busy = false; }
  }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
