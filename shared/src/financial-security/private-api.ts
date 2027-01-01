import { createPrivateKey, randomUUID, sign } from 'crypto';
import { ChallengeItem, ChallengeProposal, challengeLifetime, proposalMessage } from './challenge-proposal';
import { FinancialProof, PayoutTerms, verifyFinancialProof, WithdrawalBinding, withdrawalBatchDigest, withdrawalDigest } from './authorization';
import { ExecutionRecord, IndependentWithdrawalExecutor, ReviewState, reviewState } from './executor';
import { PostgresFinancialAuthority } from './postgres-authority';
import { PrivateRequest, signPrivateResponse, verifyPrivateRequest } from './private-transport';
import { FINANCIAL_SECURITY_POLICY as policy, withdrawalReleased } from './policy.config';
import { PaystackProviderBroker } from './provider-broker';
import { CardReturnExecutor } from './card-returns';
import { FinancialIncidentOperations } from './incident-operations';

/** What an admin must see before approving. Read by the gateway, not supplied by Billing. */
export interface WithdrawalReviewDetails {
  ownerEmail: string; ownerName: string | null; bankName: string; accountEnding: string; accountName: string; availableUsdCents: number;
}
/** Promoter-facing. Reasons are neutral and never mention risk checks. */
export interface OwnerAvailability {
  availableUsdCents: number; canRequest: boolean;
  reason: 'account_not_active' | 'temporarily_unavailable' | 'email_not_verified' | 'bank_account_needed' | 'waiting_period' | 'below_minimum' | 'contact_support' | null;
  readyAt: string | null;
  /** Deposits that are still in their 7-day wait. */
  waiting: { amountUsdCents: number; readyAt: string }[];
  /** Unspent deposits from international cards. They can only go back to the same card. */
  cardDeposits: { depositId: string; amountUsdCents: number; canReturn: boolean }[];
}
export interface WithdrawalRequestInput { userId: string; requestId: string; quoteId: string; bankAccountId: string; amountUsdCents: number }
export interface IndependentQuoteSource {
  /** Read immutable quote and current identity, destination and cleared money using a separate read-only database identity. */
  binding(input: WithdrawalRequestInput): Promise<WithdrawalBinding>;
  availability(userId: string, environment: string): Promise<OwnerAvailability>;
  /** Withdrawals waiting with their money set aside, oldest first. */
  waiting(): Promise<string[]>;
  /** Re-read the actual Billing reservation for this attempt and recalculate its naira amount. Null when anything differs. */
  payout(binding: WithdrawalBinding, attempt: number): Promise<PayoutTerms | null>;
  reviewDetails(binding: WithdrawalBinding): Promise<WithdrawalReviewDetails>;
  /** People from the list who share a bank account, now or in the past, with the owner of this withdrawal. */
  linkedPeople(binding: WithdrawalBinding, personIds: string[]): Promise<string[]>;
}
export interface WorkloadKey { publicKey: string; role: 'billing' | 'auth' | 'evidence' }
const prefix = '/internal/v1/withdrawals/';
export const FINANCIAL_PRIVATE_ROUTES: Readonly<Record<WorkloadKey['role'], readonly string[]>> = {
  billing: [...['prepare', 'confirm', 'execute', 'release', 'ready', 'queue', 'computers', 'approve', 'availability'].map(name => prefix + name),
    '/internal/v1/security/status', '/internal/v1/security/history', '/internal/v1/incidents/overview', '/internal/v1/incidents/act', '/internal/v1/provider/request', '/internal/v1/provider/webhook', '/internal/v1/card-returns/send'],
  evidence: ['/internal/v1/provider/observe'],
  auth: [`${prefix}challenge`, `${prefix}challenge-batch`],
};
/** Auth signs its requests and its proofs with one key. Each signed message names its own type, so neither can stand in for the other.
 * An entry in the workload list always wins, so Auth's list can never widen another service's access. */
export function trustedWorkloads(authKeys: Readonly<Record<string, string>>, workloads: Readonly<Record<string, WorkloadKey>>): Record<string, WorkloadKey> {
  return { ...Object.fromEntries(Object.entries(authKeys).map(([id, publicKey]) => [id, { publicKey, role: 'auth' as const }])), ...workloads };
}
const QUEUE_PAGE = 50;
export class FinancialPrivateApi {
  constructor(private readonly store: PostgresFinancialAuthority, private readonly quotes: IndependentQuoteSource,
    private readonly executor: IndependentWithdrawalExecutor, private readonly workloads: Readonly<Record<string, WorkloadKey>>,
    private readonly authKeys: Readonly<Record<string, string>>, private readonly signingKeyId: string, private readonly signingPrivateKey: string,
    private readonly providerBroker?: PaystackProviderBroker, private readonly incidents?: FinancialIncidentOperations, private readonly cardReturns?: CardReturnExecutor) {}
  private async reviewer(userId: unknown): Promise<string | undefined> {
    return typeof userId === 'string' ? this.store.transaction(async tx => (await tx.platformAdmins()).get(userId)) : undefined;
  }
  /** Why this admin cannot approve this withdrawal, or null. */
  private async blocked(record: ExecutionRecord | null, waiting: ReadonlySet<string>, userId: string, personId: string) {
    if (!record || record.state !== 'pending' || !record.owner || !waiting.has(record.binding.reference) || record.binding.policyVersion !== policy.version) return 'changed' as const;
    if (record.binding.ownerId === userId || record.binding.ownerPersonId === personId) return 'own_request' as const;
    return (await this.quotes.linkedPeople(record.binding, [personId])).length ? 'shared_bank_account' as const : null;
  }
  private async challengeItem(binding: WithdrawalBinding): Promise<ChallengeItem> {
    const { bankName, accountEnding } = await this.quotes.reviewDetails(binding);
    return { reference: binding.reference, digest: withdrawalDigest(binding), ownerId: binding.ownerId, ownerPersonId: binding.ownerPersonId,
      amountUsdCents: binding.amountUsdCents, minimumKobo: binding.minimumKobo, bankName, accountEnding };
  }
  private propose(actorId: string, personId: string, purpose: FinancialProof['purpose'], environment: 'test' | 'live', items: ChallengeItem[]): ChallengeProposal {
    const now = Date.now(), proposal: ChallengeProposal = { version: 2, keyId: this.signingKeyId, audience: 'financial-auth', challengeId: randomUUID(),
      actorId, personId, purpose, environment, policyVersion: policy.version, items, issuedAt: now, expiresAt: now + challengeLifetime(purpose), signature: '' };
    const key = createPrivateKey(this.signingPrivateKey); if (key.asymmetricKeyType !== 'ed25519') throw new Error('Invalid authority signing key');
    proposal.signature = sign(null, proposalMessage(proposal), key).toString('base64url'); return proposal;
  }
  private records(references: string[]) {
    return this.store.transaction(async tx => { const found = new Map<string, ExecutionRecord | null>(); for (const reference of references) found.set(reference, await tx.load(reference)); return found; });
  }
  private selection(value: unknown): string[] {
    if (!Array.isArray(value) || !value.length || value.length > policy.approvalBatchLimit || new Set(value).size !== value.length
      || value.some(v => typeof v !== 'string' || !/^wd_[a-f0-9]{40}$/.test(v))) throw new Error('Invalid approval selection');
    return value;
  }

  async handle(path: string, request: PrivateRequest) {
    const key = this.workloads[request?.keyId];
    if (!key || request.path !== path || !verifyPrivateRequest(request, { [request.keyId]: key.publicKey })) throw new Error('Workload authentication rejected');
    if (!FINANCIAL_PRIVATE_ROUTES[key.role]?.includes(path)) throw new Error('Workload scope denied');
    await this.store.consumeWorkloadNonce(request.keyId, request.nonce);
    const input = JSON.parse(request.body);
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid authority request');
    return signPrivateResponse(request, await this.route(path, input), this.signingKeyId, this.signingPrivateKey);
  }
  private async route(path: string, input: any): Promise<unknown> {
    if (path.startsWith('/internal/v1/provider/')) {
      if (!this.providerBroker) throw new Error('Provider broker unavailable');
      return path.endsWith('/observe') ? this.providerBroker.observe(input) : path.endsWith('/webhook')
        ? { valid: this.providerBroker.verifyWebhook(input.rawBase64, input.signature) } : this.providerBroker.call(input);
    }
    if (path === '/internal/v1/card-returns/send') {
      if (!this.cardReturns) throw new Error('Card returns unavailable');
      return this.cardReturns.send(input.returnId);
    }
    // Billing checks that the caller is a Platform Admin. Nothing here can change a stop or an approval.
    if (path.startsWith('/internal/v1/security/')) {
      if (!this.incidents) throw new Error('Security records unavailable');
      if (path.endsWith('/history')) return this.incidents.history(input);
      const personId = await this.reviewer(input.userId);
      return { ...await this.incidents.status(input.userId, input.since ?? null), ...await this.computers(input), personId: personId ?? null };
    }
    if (path.startsWith('/internal/v1/incidents/')) {
      const personId = await this.reviewer(input.userId);
      if (!this.incidents || !personId) throw new Error('Reviewer access required');
      if (path.endsWith('/overview')) return { ...await this.incidents.overview(), actorId: input.userId, personId };
      if (input.proof?.actorId !== input.userId) throw new Error('Signed reviewer action required');
      return this.incidents.submit(input.proof);
    }
    switch (path.slice(prefix.length)) {
      case 'availability': return this.quotes.availability(input.userId, input.environment);
      case 'prepare': return this.prepare(input);
      case 'challenge': return this.ownerChallenge(input);
      case 'confirm': return this.confirm(input);
      case 'queue': return this.queue(input);
      case 'computers': return this.computers(input);
      case 'challenge-batch': return this.reviewChallenge(input);
      case 'approve': return this.approve(input);
      case 'ready': return this.ready();
      case 'execute': return this.execute(input);
      case 'release': return this.executor.release(input.reference, input.attempt);
      default: throw new Error('Workload scope denied');
    }
  }

  // ── Owner ─────────────────────────────────────────────────────────────────
  private async prepare(input: WithdrawalRequestInput) {
    const binding = await this.quotes.binding(input);
    if (!withdrawalReleased(binding.environment)) throw new Error('Withdrawals are not released');
    await this.store.prepare(binding);
    return { reference: binding.reference, digest: withdrawalDigest(binding), state: 'awaiting_authorization' };
  }
  private async ownerChallenge(input: { userId: string; reference: string }) {
    const record = (await this.records([input.reference])).get(input.reference);
    if (!record || record.state !== 'pending' || record.owner || record.binding.ownerId !== input.userId || record.binding.policyVersion !== policy.version) throw new Error('Withdrawal challenge unavailable');
    return this.propose(input.userId, record.binding.ownerPersonId, 'owner_authorization', record.binding.environment, [await this.challengeItem(record.binding)]);
  }
  /** Checks the account and its money again, then records the emailed confirmation. Nothing is approved here. */
  private async confirm(input: WithdrawalRequestInput & { ownerProof: FinancialProof }) {
    const binding = await this.quotes.binding(input);
    if (!withdrawalReleased(binding.environment)) throw new Error('Withdrawals are not released');
    await this.store.prepare(binding);
    await this.store.confirm(binding.reference, input.ownerProof, this.authKeys, Date.now());
    return { state: 'waiting_for_approval', reference: binding.reference, userId: binding.ownerId, requestId: binding.requestId, quoteId: binding.quoteId,
      bankAccountId: input.bankAccountId, amountUsdCents: binding.amountUsdCents, minimumKobo: binding.minimumKobo, maximumKobo: binding.maximumKobo, digest: withdrawalDigest(binding) };
  }

  // ── Admin ─────────────────────────────────────────────────────────────────
  private async queue(input: { userId: string }) {
    const personId = await this.reviewer(input.userId);
    if (!personId) throw new Error('Reviewer access required');
    const open = await this.quotes.waiting(), waiting = new Set(open);
    const { rows, total } = await this.store.transaction(async tx => {
      const references = await tx.waiting(open, false), rows: { record: ExecutionRecord; state: ReviewState }[] = [];
      for (const reference of references.slice(0, QUEUE_PAGE)) { const record = (await tx.load(reference))!; rows.push({ record, state: await reviewState(tx, record, Date.now()) }); }
      return { rows, total: references.length };
    });
    const items: object[] = [];
    for (const { record, state } of rows) {
      const { binding } = record;
      let details: WithdrawalReviewDetails | null = null, reason = state.reason;
      try { details = await this.quotes.reviewDetails(binding); } catch { reason = 'bank_account_changed'; }
      items.push({ reference: binding.reference, digest: withdrawalDigest(binding), environment: binding.environment, requestedAt: new Date(record.owner!.recordedAt).toISOString(),
        amountUsdCents: binding.amountUsdCents, minimumKobo: binding.minimumKobo, details, reviews: state.reviewerPersonIds.length, reviewersRequired: state.reviewers,
        reviewedByYou: state.reviewerPersonIds.includes(personId), approved: state.approved, reason, recentChange: state.elevated,
        blocked: details ? await this.blocked(record, waiting, input.userId, personId) : 'changed' });
    }
    return { personId, items, total };
  }
  /** Works before an admin can approve, so they can see what setup is still missing. It returns only their own computers. */
  private async computers(input: { userId: string }) {
    if (typeof input.userId !== 'string') throw new Error('Account required');
    const computers = await this.store.transaction(tx => tx.computers(input.userId));
    return { ...computers, canReview: !!await this.reviewer(input.userId) };
  }
  /** Signs exactly the requests this admin can approve now, and says which ones were left out. */
  private async reviewChallenge(input: { userId: string; items: { reference: string; digest: string }[] }) {
    const references = this.selection(input.items?.map(item => item?.reference)), personId = await this.reviewer(input.userId);
    if (!personId) throw new Error('Independent identity required');
    const waiting = new Set(await this.quotes.waiting()), records = await this.records(references), items: ChallengeItem[] = [], leftOut: { reference: string; reason: string }[] = [];
    let environment: 'test' | 'live' | undefined;
    for (const { reference, digest } of input.items) {
      const record = records.get(reference) ?? null;
      let reason: string | null = await this.blocked(record, waiting, input.userId, personId);
      if (!reason && (withdrawalDigest(record!.binding) !== digest || (environment && record!.binding.environment !== environment))) reason = 'changed';
      if (!reason) try { items.push(await this.challengeItem(record!.binding)); environment = record!.binding.environment; } catch { reason = 'changed'; }
      if (reason) leftOut.push({ reference, reason });
    }
    return { proposal: items.length ? this.propose(input.userId, personId, 'independent_review', environment!, items) : null, leftOut };
  }
  /** One authenticator code covers the selection. The registered computer signs each payout, so each stands alone. */
  private async approve(input: { userId: string; covered: string[]; stepUp: FinancialProof; items: { reference: string; proof: FinancialProof }[] }) {
    const references = this.selection(input.items?.map(item => item?.reference)), waiting = new Set(await this.quotes.waiting()), stepUp = input.stepUp;
    const before = await this.records(references), linked = new Map<string, string | null>();
    for (const reference of references) linked.set(reference, await this.blocked(before.get(reference) ?? null, waiting, input.userId, stepUp?.personId));
    return this.store.transaction(async tx => {
      const now = Date.now(), personId = (await tx.platformAdmins()).get(input.userId);
      if (!personId || stepUp?.actorId !== input.userId || stepUp.personId !== personId
        || !verifyFinancialProof(stepUp, { digest: withdrawalBatchDigest(stepUp.environment, input.covered), environment: stepUp.environment, purpose: 'independent_review', method: 'totp' }, this.authKeys, now)) throw new Error('Reviewer authenticator confirmation required');
      await tx.consumeStepUp(stepUp.nonce);
      const approved: string[] = [], leftOut: { reference: string; reason: string }[] = []; let totalUsdCents = 0;
      for (const { reference, proof } of input.items) {
        const record = await tx.load(reference), digest = record && withdrawalDigest(record.binding);
        let reason = linked.get(reference) ?? (record?.state !== 'pending' ? 'changed' : null);
        if (!reason && (!input.covered.includes(digest!) || record!.binding.environment !== stepUp.environment)) reason = 'not_covered';
        if (!reason) {
          const publicKey = proof?.actorId === input.userId && proof.personId === personId ? await tx.devicePublicKey(proof.keyId, proof.actorId, proof.personId) : null;
          if (!publicKey || Object.values(this.authKeys).includes(publicKey) || !verifyFinancialProof(proof, { digest: digest!, environment: record!.binding.environment,
            purpose: 'independent_review', method: 'device' }, { [proof.keyId]: publicKey }, now)) reason = 'computer_not_registered';
        }
        if (reason) { leftOut.push({ reference, reason }); continue; }
        await tx.attachReview(reference, { proof, recordedAt: now });
        approved.push(reference); totalUsdCents += record!.binding.amountUsdCents;
      }
      if (approved.length) await tx.notice('payouts_approved', input.userId, { count: approved.length, totalUsdCents });
      return { approved, leftOut };
    });
  }

  // ── Sending ───────────────────────────────────────────────────────────────
  /** What Billing's background job may send now. Everything is checked again by execute. */
  private async ready() {
    const open = await this.quotes.waiting(), available = await this.executor.available();
    return this.store.transaction(async tx => {
      const approved: string[] = [], ready: { reference: string; ownerId: string }[] = [];
      for (const reference of (await tx.waiting(open, true)).slice(0, 200)) {
        const record = (await tx.load(reference))!, state = await reviewState(tx, record, Date.now());
        if (state.approved) approved.push(reference);
        if (available && state.ready && ready.length < 20) ready.push({ reference, ownerId: record.binding.ownerId });
      }
      return { available, checksSeenAt: await tx.checksSeenAt(), approved, ready };
    });
  }
  private async execute(input: { reference: string; userId: string; digest: string; attempt: number }) {
    const record = (await this.records([input.reference])).get(input.reference);
    if (!record || record.binding.ownerId !== input.userId || withdrawalDigest(record.binding) !== input.digest) throw new Error('Withdrawal execution binding mismatch');
    const { binding } = record, digest = input.digest;
    const payout = await this.quotes.payout(binding, input.attempt);
    if (!payout) return { reference: binding.reference, digest, state: 'held', reason: 'reservation_mismatch' };
    if ((await this.quotes.linkedPeople(binding, record.reviews.map(review => review.proof.personId))).length) return { reference: binding.reference, digest, state: 'held', reason: 'reviewer_linked_to_owner' };
    return { ...await this.executor.execute(binding.reference, payout, input.attempt), digest };
  }
}
