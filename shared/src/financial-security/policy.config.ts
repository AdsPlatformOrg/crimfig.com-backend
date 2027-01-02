/** Reviewed in source control. Environment variables cannot override monetary policy. */
export const FINANCIAL_SECURITY_POLICY = Object.freeze({
  version: 'withdrawal-requests-2026-12-31-v2',
  // Master switch. When true, every eligible account in the released environments can ask; an admin approves each payout.
  executionEnabled: true as boolean,
  releasedEnvironments: Object.freeze(['test', 'live']) as readonly string[],
  rail: 'paystack', currency: 'NGN',
  minimumWithdrawalUsdCents: 500,
  withdrawalUsdCents: 25_000,
  ownerDayUsdCents: 50_000,
  destinationDayUsdCents: 50_000,
  platformHourUsdCents: 100_000,
  platformDayUsdCents: 250_000,
  outstandingUsdCents: 100_000,
  hotFloatUsdCents: 300_000,
  secondReviewerAboveUsdCents: 10_000,
  /** In the first week after an account or bank change, one admin can approve up to this much per person a day. Above it, two. */
  recentChangeSingleReviewerDayUsdCents: 2_500,
  destinationCooldownMs: 24 * 60 * 60 * 1000,
  recoveryCooldownMs: 48 * 60 * 60 * 1000,
  /** How long a new authenticator app waits before it can confirm admin access changes and money actions. Withdrawals use recoveryCooldownMs. */
  adminAuthenticatorWaitMs: 48 * 60 * 60 * 1000,
  /** JED, 2027-01-02: a new authenticator app can approve another admin's device after 5 minutes. The device itself still waits recoveryCooldownMs. */
  computerApprovalWaitMs: 5 * 60 * 1000,
  proofLifetimeMs: 5 * 60 * 1000,
  emailCodeLifetimeMs: 10 * 60 * 1000,
  /** An approval that has not been sent by then must be given again. */
  approvalLifetimeMs: 48 * 60 * 60 * 1000,
  approvalBatchLimit: 20,
  /** The naira sent may be this far below or above the first quote. Beyond that the owner confirms again. */
  rateDropBps: 200,
  rateRiseBps: 1_000,
  approvalReminderMs: 24 * 60 * 60 * 1000,
  assessmentLifetimeMs: 30_000,
  alertSubmissionTargetMs: 10_000,
  acknowledgementTargetMs: 5 * 60 * 1000,
  maximumReminderRounds: 12,
  privateRequestsPerMinute: 120,
  recipients: Object.freeze(['jed@crimfig.com', 'jedacctwo@gmail.com']),
});

/** Source-reviewed release scope. No environment variable or request can widen it. */
export function withdrawalReleased(environment: string, policy: Pick<typeof FINANCIAL_SECURITY_POLICY,
  'executionEnabled' | 'releasedEnvironments'> = FINANCIAL_SECURITY_POLICY): boolean {
  return policy.executionEnabled === true && policy.releasedEnvironments.includes(environment);
}
/** The naira range the owner accepts and the admin approves, taken from the first quote. */
export function payoutRange(quotedKobo: number): { minimumKobo: number; maximumKobo: number } {
  if (!Number.isSafeInteger(quotedKobo) || quotedKobo <= 0) throw new Error('Invalid quoted payout');
  return { minimumKobo: Math.ceil(quotedKobo * (10_000 - FINANCIAL_SECURITY_POLICY.rateDropBps) / 10_000),
    maximumKobo: Math.floor(quotedKobo * (10_000 + FINANCIAL_SECURITY_POLICY.rateRiseBps) / 10_000) };
}
