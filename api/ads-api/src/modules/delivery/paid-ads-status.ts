import { AUCTION_RULES, paidAdsSwitchedOn } from '@crimfig/shared';
import { OpportunityHttpError, type OpportunityClient } from '../billing/opportunity-client';
import { paidDeliveryReadiness } from './paid-delivery-policy';

const messages = {
  PAID_ADS_OFF: 'Paid ads are switched off.',
  AUCTION_RULES_MISMATCH: 'Ads and Billing are using different auction rules. Release both services.',
  BILLING_NOT_CONFIGURED: 'Ads has no connection details for Billing.',
  BILLING_KEY_REJECTED: "Billing did not accept the Ads service's key.",
  EVIDENCE_KEY_MISSING: 'A service cannot sign ad records.',
  BILLING_UNREACHABLE: 'Billing could not be checked.',
} as const;
type ReasonCode = keyof typeof messages;

/** Asks Ads and Billing whether paid ads can run. An unanswered check is never reported as ready. */
export async function paidAdsStatus(db: any, billing?: Pick<OpportunityClient, 'status'>) {
  const codes = new Set<ReasonCode>();
  const own = paidDeliveryReadiness(await paidAdsSwitchedOn(db));
  own.blockers.forEach(code => codes.add(code));
  if (!codes.has('BILLING_NOT_CONFIGURED')) {
    try {
      if (!billing) throw new Error('Billing client unavailable');
      const answer = await billing.status();
      if (answer.rulesVersion !== AUCTION_RULES.version) codes.add('AUCTION_RULES_MISMATCH');
      for (const code of answer.reasonCodes) codes.add(Object.hasOwn(messages, code) ? code as ReasonCode : 'BILLING_UNREACHABLE');
      if (!answer.ready && !answer.reasonCodes.length) codes.add('BILLING_UNREACHABLE');
    } catch (error) {
      const status = error instanceof OpportunityHttpError ? error.upstreamStatus : null;
      codes.add(status === 401 || status === 403 ? 'BILLING_KEY_REJECTED' : 'BILLING_UNREACHABLE');
    }
  }
  return {
    ready: codes.size === 0,
    reasons: [...codes].map(code => ({ code, message: messages[code] })),
    rulesVersion: AUCTION_RULES.version,
    checkedAt: new Date().toISOString(),
  };
}
