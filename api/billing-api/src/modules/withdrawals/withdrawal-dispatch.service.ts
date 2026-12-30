import { Injectable, Optional, ServiceUnavailableException } from '@nestjs/common';
import { WithdrawalAuthorityClient } from './withdrawal-authority.client';
import { PaystackService } from '../providers/paystack.service';
import { WithdrawalLedgerService } from './withdrawal-ledger.service';
import { verifiedTransferOutcome } from './withdrawal-state';

/** Sends approved withdrawals. Used only by the background job; nobody can trigger a payout over the public API. */
@Injectable()
export class WithdrawalDispatchService {
  constructor(private readonly ledger: WithdrawalLedgerService, private readonly paystack: PaystackService,
    @Optional() private readonly authority?: WithdrawalAuthorityClient) {}

  async dispatch(userId: string, reference: string) {
    if (!this.authority) throw new ServiceUnavailableException('Independent withdrawal execution is unavailable');
    this.authority.assertReleased();
    const pending = await this.ledger.dispatchIntent(userId, reference, false);
    if (pending.dispatchStarted) return { reference, status: pending.status, confirmation: 'recovery_required' };
    if (!pending.authorityDigest) throw new ServiceUnavailableException('This legacy withdrawal requires independent reconciliation');
    const intent = await this.ledger.dispatchIntent(userId, reference, true);
    if (!intent.claimed) return { reference, status: intent.status, confirmation: intent.confirmAgain ? 'confirm_again' : 'recovery_required' };
    let state: string | undefined;
    try { state = (await this.authority.execute(intent)).state; } catch { /* The gateway decides below whether anything started. */ }
    if (state === 'submitted') {
      await this.ledger.sent(userId, reference, intent.amountUsdCents);
      return { reference, status: intent.status, confirmation: 'pending' };
    }
    if (await this.closeUnsent(reference, intent.attempt)) return { reference, status: 'pending', confirmation: 'held' };
    return { reference, status: intent.status, confirmation: 'unconfirmed' };
  }
  /** Puts a payout back in the queue only when the gateway confirms that this attempt never started and never can. */
  private async closeUnsent(reference: string, attempt: number) {
    try { return (await this.authority!.release(reference, attempt)).released === true && await this.ledger.reopen(reference, attempt); }
    catch { return false; }
  }
  /** The gateway says "not sent" only when Paystack refused the transfer and later confirmed that it does not exist. */
  private async returnRefused(reference: string, attempt: number) {
    try {
      if ((await this.authority!.release(reference, attempt)).state !== 'not_sent') return false;
    } catch { return false; }
    await this.ledger.returnNotSent(reference, attempt); return true;
  }
  /** For a payout that was started but has no result: reopen it if it never left, otherwise ask Paystack. */
  async settle(userId: string, reference: string) {
    const intent = await this.ledger.dispatchIntent(userId, reference, false);
    if (this.authority && intent.dispatchStarted && intent.attempt && await this.closeUnsent(reference, intent.attempt)) return { reference, status: 'pending', confirmation: 'held' };
    if (intent.dispatchStarted && intent.attempt && await this.returnRefused(reference, intent.attempt)) return { reference, status: 'failed', confirmation: 'confirmed' };
    return this.recover(userId, reference);
  }

  async recover(userId: string, reference: string) {
    const intent = await this.ledger.dispatchIntent(userId, reference, false);
    if (!intent.dispatchStarted) return { reference, status: intent.status, confirmation: 'not_dispatched' };
    try { return await this.consume(intent, await this.paystack.verifyTransfer(reference)); }
    catch { return { reference, status: intent.status, refund: intent.refund, confirmation: 'unconfirmed' }; }
  }

  private async consume(intent: Awaited<ReturnType<WithdrawalLedgerService['dispatchIntent']>>, data: unknown) {
    const proof = data as { status?: string } | null;
    const expected = { reference: intent.reference, amountKobo: intent.amountKobo, recipientCode: intent.recipientCode,
      domain: intent.domain, transferCode: intent.transferCode };
    if (proof && ['pending', 'otp', 'received', 'queued'].includes(proof.status || '')) {
      // Same strict evidence binding as terminal events; only status classification differs.
      verifiedTransferOutcome(expected, { ...proof, status: 'success' });
      const current = await this.ledger.dispatchIntent(intent.userId, intent.reference, false);
      if (['completed', 'failed', 'reversed'].includes(current.status)) return { reference: intent.reference, status: current.status, refund: current.refund, confirmation: 'confirmed' };
      return { reference: intent.reference, status: current.status,
        confirmation: proof.status === 'otp' ? 'operator_approval_required' : 'pending' };
    }
    verifiedTransferOutcome(expected, data);
    await this.ledger.complete(intent.reference, data);
    const current = await this.ledger.dispatchIntent(intent.userId, intent.reference, false);
    return { reference: intent.reference, status: current.status, refund: current.refund, confirmation: 'confirmed' };
  }
}
