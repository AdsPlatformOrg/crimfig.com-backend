import { Injectable, ServiceUnavailableException, ForbiddenException } from '@nestjs/common';
import { CardReturnResult, OwnerAvailability, SecurityEntry, SecurityHistoryInput, SecurityStatus, AdminActionProof, FINANCIAL_SECURITY_POLICY as policy, FinancialProof, withdrawalReleased, signPrivateRequest, readPrivateResponse } from '@crimfig/shared';

@Injectable()
export class WithdrawalAuthorityClient {
  /** What this account can ask for now. Reasons are neutral: risk checks are for staff only. */
  async availability(userId: string, environment: string): Promise<{ available: boolean; reason: string | null; availableUsdCents: number | null; readyAt: string | null } & Pick<OwnerAvailability, 'waiting' | 'cardDeposits'>> {
    const closed = { available: false, reason: 'temporarily_unavailable', availableUsdCents: null, readyAt: null, waiting: [], cardDeposits: [] };
    if (!withdrawalReleased(environment)) return { ...closed, reason: 'not_open' };
    try {
      const result = await this.call('/internal/v1/withdrawals/availability', { userId, environment });
      if (typeof result?.canRequest !== 'boolean' || !Number.isSafeInteger(result.availableUsdCents)) return closed;
      return { available: result.canRequest, reason: result.reason, availableUsdCents: result.availableUsdCents, readyAt: result.readyAt, waiting: result.waiting ?? [], cardDeposits: result.cardDeposits ?? [] };
    } catch { return closed; }
  }
  assertReleased(): void {
    if (!policy.executionEnabled) throw new ServiceUnavailableException('New withdrawal execution is held while independent security controls are being activated. Existing requests remain available for status checks.');
    this.credentials();
  }
  private credentials() {
    try {
      const url = new URL(process.env.FINANCIAL_AUTHORITY_URL || '');
      const privateKey = process.env.BILLING_FINANCIAL_WORKLOAD_PRIVATE_KEY;
      const keyId = process.env.BILLING_FINANCIAL_WORKLOAD_KEY_ID;
      const keys = JSON.parse(process.env.FINANCIAL_AUTHORITY_PUBLIC_KEYS || '{}');
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/'
        || !privateKey || !keyId || !keys || Array.isArray(keys) || !Object.keys(keys).length) throw new Error();
      return { origin: url.origin, privateKey, keyId, keys };
    } catch { throw new ServiceUnavailableException('Independent withdrawal authority is not configured'); }
  }
  private async call(path: string, body: unknown): Promise<any> {
    const c = this.credentials(); const request = signPrivateRequest(path, body, c.keyId, c.privateKey);
    const response = await fetch(`${c.origin}${path}`, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(path.endsWith('/execute') || path.endsWith('/send') ? 20_000 : 8000),
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request) });
    if (!response.ok) throw new ServiceUnavailableException('Independent withdrawal approval is unavailable');
    const value = await response.text(); if (Buffer.byteLength(value) > 65536) throw new ServiceUnavailableException('Invalid authority response');
    return readPrivateResponse(JSON.parse(value), request, c.keys);
  }
  /** The gateway checks the account, bank account and money again before it records the emailed confirmation. */
  async confirm(params: { userId: string; requestId: string; bankAccountId: string; amountUsdCents: number; quoteId: string; ownerProof?: FinancialProof }) {
    this.assertReleased();
    if (!params.ownerProof) throw new ForbiddenException('Confirm this withdrawal with the code we emailed you');
    const result = await this.call('/internal/v1/withdrawals/confirm', params);
    if (result?.state !== 'waiting_for_approval' || result.userId !== params.userId || result.requestId !== params.requestId
      || result.quoteId !== params.quoteId || result.amountUsdCents !== params.amountUsdCents || result.bankAccountId !== params.bankAccountId
      || !/^[a-f0-9]{64}$/.test(result.digest)) throw new ForbiddenException('This withdrawal could not be confirmed. Start again.');
    return result.digest as string;
  }
  async prepare(params: { userId: string; requestId: string; bankAccountId: string; amountUsdCents: number; quoteId: string }) {
    const result = await this.call('/internal/v1/withdrawals/prepare', params);
    if (result?.state !== 'awaiting_authorization' || !/^wd_[a-f0-9]{40}$/.test(result.reference) || !/^[a-f0-9]{64}$/.test(result.digest)) throw new ServiceUnavailableException('Withdrawal authorization could not be prepared');
    return result;
  }
  async queue(userId: string) {
    const result = await this.call('/internal/v1/withdrawals/queue', { userId });
    if (typeof result?.personId !== 'string' || !Array.isArray(result.items) || !Number.isSafeInteger(result.total)) throw new ServiceUnavailableException('Withdrawal requests are unavailable');
    return result;
  }
  async computers(userId: string): Promise<{ keyIds: string[]; waiting: { keyId: string; usableFrom: string }[]; canReview: boolean }> {
    const result = await this.call('/internal/v1/withdrawals/computers', { userId });
    if (typeof result?.canReview !== 'boolean' || !Array.isArray(result.keyIds)) throw new ServiceUnavailableException('Registered computers are unavailable');
    // An older gateway does not send the waiting list.
    return { keyIds: result.keyIds, waiting: Array.isArray(result.waiting) ? result.waiting : [], canReview: result.canReview };
  }
  async approve(userId: string, body: { covered: string[]; stepUp: FinancialProof; items: { reference: string; proof: FinancialProof }[] }) {
    if (body.stepUp?.actorId !== userId || body.stepUp.purpose !== 'independent_review' || !body.items.every(item => item?.proof?.actorId === userId)) throw new ForbiddenException('Confirm with your authenticator app');
    const result = await this.call('/internal/v1/withdrawals/approve', { userId, covered: body.covered, stepUp: body.stepUp,
      items: body.items.map(({ reference, proof }) => ({ reference, proof })) });
    if (!Array.isArray(result?.approved) || !Array.isArray(result.leftOut)) throw new ServiceUnavailableException('The approval could not be confirmed. Refresh the list to check.');
    return result;
  }
  async ready(): Promise<{ available: boolean; checksSeenAt: string | null; approved: string[]; ready: { reference: string; ownerId: string }[] }> {
    const result = await this.call('/internal/v1/withdrawals/ready', {});
    if (typeof result?.available !== 'boolean' || !Array.isArray(result.approved) || !Array.isArray(result.ready)) throw new ServiceUnavailableException('Withdrawal approvals are unavailable');
    return result;
  }
  async release(reference: string, attempt: number): Promise<{ released: boolean; state: string }> {
    const result = await this.call('/internal/v1/withdrawals/release', { reference, attempt });
    if (typeof result?.released !== 'boolean') throw new ServiceUnavailableException('Payout state is unconfirmed');
    return result;
  }
  /** Open to every Platform Admin with Billing access. It holds no signatures, keys or bank details. */
  async securityStatus(userId: string, since: string | null): Promise<SecurityStatus & { personId: string | null; keyIds: string[]; waiting: { keyId: string; usableFrom: string }[]; canReview: boolean }> {
    const result = await this.call('/internal/v1/security/status', { userId, since });
    if (!Array.isArray(result?.stops) || !Array.isArray(result.problems) || !Number.isSafeInteger(result.newCount)) throw new ServiceUnavailableException('Security status is unavailable');
    return result;
  }
  async securityHistory(input: SecurityHistoryInput): Promise<{ entries: SecurityEntry[]; more: boolean }> {
    const result = await this.call('/internal/v1/security/history', input);
    if (!Array.isArray(result?.entries) || typeof result.more !== 'boolean') throw new ServiceUnavailableException('Security history is unavailable');
    return result;
  }
  async incidents(userId: string) { return this.call('/internal/v1/incidents/overview', { userId }); }
  async actOnIncident(userId: string, proof: AdminActionProof) {
    if (proof?.actorId !== userId) throw new ForbiddenException('Signed reviewer action required');
    const result = await this.call('/internal/v1/incidents/act', { userId, proof });
    if (!['recorded', 'applied', 'refused'].includes(result?.state)) throw new ServiceUnavailableException('Action could not be confirmed');
    return result;
  }
  /** Paystack is asked for a refund once. Repeating this only looks up the result. */
  async sendCardReturn(returnId: string): Promise<CardReturnResult> {
    this.assertReleased();
    const result = await this.call('/internal/v1/card-returns/send', { returnId });
    if (result?.returnId !== returnId || !['held', 'unknown', 'refused', 'accepted'].includes(result.state) || (result.state === 'accepted' && !/^\d{1,20}$/.test(result.refundId))) throw new ServiceUnavailableException('Card return is unconfirmed');
    return result;
  }
  async execute(intent: { userId: string; reference: string; attempt: number; authorityDigest?: string }) {
    this.assertReleased();
    if (!intent.authorityDigest) throw new ForbiddenException('Legacy withdrawal requires independent reconciliation');
    const result = await this.call('/internal/v1/withdrawals/execute', { userId: intent.userId, reference: intent.reference, attempt: intent.attempt, digest: intent.authorityDigest });
    if (result?.reference !== intent.reference || result.digest !== intent.authorityDigest
      || !['held', 'recovery_required', 'submitted', 'unknown'].includes(result.state)) throw new ServiceUnavailableException('Withdrawal execution is unconfirmed');
    return result;
  }
}
