import { FINANCIAL_SECURITY_POLICY as policy, withdrawalReleased } from './policy.config';
import { ProviderRefusedError } from './paystack-adapter';
import { evaluateWithdrawal, IndependentAssessment, independentReviewQuorum, ownerConfirmed, PayoutTerms, payoutWithinBinding, RecordedProof, reviewersRequired, validReviews, WithdrawalBinding, withdrawalDigest } from './authorization';

export interface ExecutionRecord {
  binding: WithdrawalBinding;
  /** Null until the owner's emailed code was accepted. */
  owner: RecordedProof | null;
  reviews: RecordedProof[];
  state: 'pending' | 'started' | 'unknown' | 'submitted';
  payout: PayoutTerms | null;
  /** How the payout ended, once known. `not_sent`: Paystack refused it and later confirmed that it does not exist. */
  outcome?: 'success' | 'failed' | 'reversed' | 'not_sent' | null;
  /** Billing may only send again with a higher attempt number than the last one closed. */
  closedAttempt: number;
}
export interface AuthorityTransaction {
  load(reference: string): Promise<ExecutionRecord | null>;
  assess(binding: WithdrawalBinding): Promise<IndependentAssessment>;
  platformAdmins(): Promise<ReadonlyMap<string, string>>;
  reviewKeys(): Promise<Readonly<Record<string, string>>>;
  consumedNonces(nonces: string[]): Promise<ReadonlySet<string>>;
  /** Atomically allocate all exposure, fix the payout, consume proof nonces and persist started before external I/O. */
  claim(binding: WithdrawalBinding, payout: PayoutTerms, nonces: string[]): Promise<void>;
  closeAttempt(reference: string, attempt: number): Promise<void>;
  /** Same transaction as state change; creates both recipient intents atomically. */
  audit(reference: string, event: string): Promise<void>;
}
export interface ExecutionAuthorityStore {
  /** Serialized global allocation lock plus reference lock, with transaction/statement timeouts. */
  transaction<T>(work: (tx: AuthorityTransaction) => Promise<T>): Promise<T>;
  recordSubmission(reference: string, digest: string, providerReceipt: string): Promise<void>;
  recordUnknown(reference: string, digest: string): Promise<void>;
  /** Paystack clearly refused. The payout stays unresolved until a later lookup confirms that nothing was sent. */
  recordRefused(reference: string, digest: string): Promise<void>;
  /** Tells the admins at most once a day. */
  recordLowBalance(reference: string): Promise<void>;
}
export interface IsolatedPayoutAdapter {
  balanceKobo(): Promise<number>;
  submit(binding: WithdrawalBinding, payout: PayoutTerms): Promise<{ reference: string; digest: string; receipt: string }>;
}
export interface ExecutionReadiness {
  /** Supplied by trusted deployment capability checks, never a public request or an env boolean alone. */
  independentlyVerified(): Promise<boolean>;
}
export type ExecutionResult = { reference: string; state: 'held' | 'recovery_required' | 'submitted' | 'unknown'; reason?: string };
export interface ReviewState { approved: boolean; ready: boolean; reviewers: 1 | 2; reviewerPersonIds: string[]; reason: string | null; elevated: boolean }

/** One view of a waiting withdrawal, used for the admin's list and to decide what can be sent. */
export async function reviewState(tx: AuthorityTransaction, record: ExecutionRecord, now: number): Promise<ReviewState> {
  const { binding } = record;
  let assessment: IndependentAssessment | null = null;
  try { assessment = await tx.assess(binding); } catch { /* Reported as assessment_unavailable. */ }
  const decision = evaluateWithdrawal(binding, assessment, now), elevated = assessment?.risk === 'elevated';
  const reviewers = reviewersRequired(binding.amountUsdCents, elevated, assessment?.ownerDayUsdCents);
  const consumed = await tx.consumedNonces(record.reviews.map(review => review.proof.nonce));
  const people = [...new Set(validReviews(binding, record.reviews, await tx.reviewKeys(), now, await tx.platformAdmins(), consumed).map(proof => proof.personId))];
  const approved = people.length >= reviewers;
  return { approved, ready: approved && decision.outcome === 'review', reviewers, reviewerPersonIds: people, elevated,
    reason: decision.outcome === 'review' ? null : decision.reason };
}

/** Runs ONLY in the separately administered execution process. No generic URL, amount or recipient API. */
export class IndependentWithdrawalExecutor {
  constructor(private readonly store: ExecutionAuthorityStore, private readonly adapter: IsolatedPayoutAdapter,
    private readonly readiness: ExecutionReadiness, private readonly authKeys: Readonly<Record<string, string>>,
    private readonly clock: () => number = Date.now) {}

  async execute(reference: string, payout: PayoutTerms, attempt: number): Promise<ExecutionResult> {
    if (!/^wd_[a-f0-9]{40}$/.test(reference)) throw new Error('Invalid withdrawal reference');
    // A source-reviewed release is required. Neither readiness nor caller input can override this switch.
    if (!policy.executionEnabled) return { reference, state: 'held', reason: 'execution_not_released' };
    return this.executeReleased(reference, payout, attempt);
  }
  async available(): Promise<boolean> {
    if (!policy.executionEnabled) return false;
    try { return await this.readiness.independentlyVerified(); } catch { return false; }
  }
  /** Closes one attempt that never started. After this, a late copy of that attempt cannot send anything. */
  async release(reference: string, attempt: number): Promise<{ released: boolean; state: ExecutionRecord['state'] | 'not_sent' }> {
    if (!Number.isSafeInteger(attempt) || attempt < 1) throw new Error('Invalid payout attempt');
    return this.store.transaction(async tx => {
      const record = await tx.load(reference);
      if (!record) throw new Error('Unknown withdrawal');
      if (record.state !== 'pending') return { released: false, state: record.outcome === 'not_sent' ? 'not_sent' : record.state };
      if (record.closedAttempt < attempt) { await tx.closeAttempt(reference, attempt); await tx.audit(reference, `payout_attempt_${attempt}_closed`); }
      return { released: true, state: record.state };
    });
  }

  private async executeReleased(reference: string, payout: PayoutTerms, attempt: number): Promise<ExecutionResult> {
    if (!await this.readiness.independentlyVerified()) return { reference, state: 'held', reason: 'protection_unavailable' };
    let balanceKobo: number;
    try { balanceKobo = await this.adapter.balanceKobo(); } catch { return { reference, state: 'held', reason: 'provider_unavailable' }; }
    const authorized = await this.store.transaction(async tx => {
      const record = await tx.load(reference);
      if (!record || record.binding.reference !== reference) throw new Error('Unknown withdrawal');
      if (record.state !== 'pending') return null;
      const { binding } = record;
      const deny = async (reason: string) => { await tx.audit(reference, reason); return { denied: reason } as const; };
      if (!withdrawalReleased(binding.environment)) return deny('outside_release_scope');
      if (!Number.isSafeInteger(attempt) || attempt <= record.closedAttempt) return deny('attempt_closed');
      if (!payoutWithinBinding(binding, payout)) return deny('payout_outside_approved_range');
      const now = this.clock();
      const assessment = await tx.assess(binding);
      const decision = evaluateWithdrawal(binding, assessment, now);
      if (decision.outcome !== 'review') return deny(decision.reason);
      if (!record.owner || record.owner.recordedAt > now || !ownerConfirmed(binding, record.owner, this.authKeys)) return deny('owner_proof_rejected');
      const ownerNonce = record.owner.proof.nonce;
      const consumed = await tx.consumedNonces([ownerNonce, ...record.reviews.map(review => review.proof.nonce)]);
      if (consumed.has(ownerNonce)) return deny('owner_proof_replayed');
      const grants = await tx.platformAdmins(), reviewKeys = await tx.reviewKeys();
      if (!independentReviewQuorum(binding, record.reviews, reviewKeys, now, decision.reviewers, grants, consumed)) return deny('independent_review_required');
      const claimTime = this.clock();
      if (claimTime - assessment.observedAt > policy.assessmentLifetimeMs
        || !independentReviewQuorum(binding, record.reviews, reviewKeys, claimTime, decision.reviewers, grants, consumed)) return deny('authorization_expired_before_claim');
      // Consume only reviews that count, so untrusted extra entries cannot poison nonce storage.
      const reviewNonces = validReviews(binding, record.reviews, reviewKeys, claimTime, grants, consumed).map(proof => proof.nonce);
      if (reviewNonces.includes(ownerNonce)) return deny('nonce_collision');
      // Only an approved payout with a valid amount can report a low balance.
      if (!(balanceKobo >= payout.amountKobo + payout.feeKobo)) return deny('low_balance');
      await tx.claim(binding, payout, [...new Set([ownerNonce, ...reviewNonces])]);
      await tx.audit(reference, 'execution_started');
      return { binding } as const;
    });
    if (!authorized) return { reference, state: 'recovery_required' };
    if ('denied' in authorized) {
      if (authorized.denied === 'low_balance') await this.store.recordLowBalance(reference);
      return { reference, state: 'held', reason: authorized.denied };
    }
    const binding = authorized.binding;
    const digest = withdrawalDigest(binding);
    try {
      // Never retry this write. The isolated provider approval callback rechecks freeze/revocation before approval.
      const result = await this.adapter.submit(binding, payout);
      if (result.reference !== reference || result.digest !== digest || !result.receipt) throw new Error('Unbound provider receipt');
      await this.store.recordSubmission(reference, digest, result.receipt);
      return { reference, state: 'submitted' };
    } catch (error) {
      if (error instanceof ProviderRefusedError) { await this.store.recordRefused(reference, digest); return { reference, state: 'unknown', reason: 'provider_refused' }; }
      // A persistence failure after provider acceptance is also unknown; it is never safe to resend/refund.
      await this.store.recordUnknown(reference, digest);
      return { reference, state: 'unknown' };
    }
  }
}
