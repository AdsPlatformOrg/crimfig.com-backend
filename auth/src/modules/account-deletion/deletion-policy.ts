import { FINANCIAL_SECURITY_POLICY } from '@crimfig/shared';

const DAY_MS = 24 * 60 * 60 * 1000;
export const DELETION_POLICY = {
  /** Inside our published 30 days. Counted from the day the request arrived. */
  dueMs: 28 * DAY_MS,
  remindMs: 7 * DAY_MS,
  /** How long payment records and the locked record stay after closing. */
  keepYears: 6,
  /** Staff may enter a request that arrived earlier by email. */
  oldestReceivedMs: 60 * DAY_MS,
  ownerLinkLifetime: '7d',
  ownerLinkResendMs: 60 * 60 * 1000,
  /** A checkout older than this was abandoned. Late money still reaches the kept wallet. */
  openDepositMs: 3 * DAY_MS,
  /** Less than this cannot be withdrawn, so the person may agree to close the account anyway. */
  smallBalanceUsdCents: FINANCIAL_SECURITY_POLICY.minimumWithdrawalUsdCents,
} as const;
export const OPEN_STATES = ['waiting_for_owner', 'to_review', 'approved_once', 'deleting'] as const;
export const FINISHED_STATES = ['done', 'refused', 'cancelled'] as const;
/** The owner link proves who owns the address. It signs nobody in. */
export const OWNER_LINK_PURPOSE = 'account_deletion';
