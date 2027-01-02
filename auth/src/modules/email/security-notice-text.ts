import type { SecurityEmailKind } from '@crimfig/database/schema';

/** These two make their own link, so they are not plain notices. */
export type NoticeKind = Exclude<SecurityEmailKind, 'confirm_email' | 'deletion_confirm'>;

const NOT_YOU = 'If this was not you, change your password and contact support right away.';
const usd = (cents: unknown) => `$${(Number(cents) / 100).toFixed(2)}`;
const CHECK_ADMINS = 'If you did not expect this, check the administrator list right away.';
const areas: Record<string, string> = { ads: 'Ads', auth: 'Accounts', billing: 'Billing', auth_finance: 'Withdrawal approvals' };
const ratePauses: Record<string, string> = { no_rate: 'No rate has been saved yet.', rate_too_old: 'The new rate was already more than 24 hours old.', last_rate_too_old: 'The last good rate is more than 5 days old.', check_failed: 'No usable answer came back.', official_rate_missing: 'The official rate used for comparison is missing.', sudden_change: 'The rate moved more than 5% at once. An administrator can accept it on the Security page in Billing.',
  below_official_rate: 'The rate is below the official rate.', too_far_above_official_rate: 'The rate is more than 15% above the official rate.', buy_not_above_sell: 'The buy rate is not above the sell rate.' };
const wait = 'Withdrawals wait 48 hours after this change.';
/** Account owners never see why staff made a decision. Admin emails never name the account owner. */
export function securityNoticeText(kind: NoticeKind, detail: Record<string, unknown>): { subject: string; body: string; ignore?: string; code?: string; link?: { label: string; path: string; site?: 'auth' } } {
  const amount = usd(detail.amountUsdCents), bank = `${detail.bankName}, account ending ${detail.bankEnding}`;
  const reason = detail.reason ? ` Reason: ${String(detail.reason).replace(/[.\s]*$/, '')}.` : '';
  const campaign = `/campaigns/${detail.campaignId}`, website = `/publisher/websites/${detail.websiteId}`;
  switch (kind) {
    case 'password_changed': return { subject: 'Your password was changed', body: `The password for your CRIMFIG account was changed and you were signed out everywhere. ${wait}`, ignore: NOT_YOU };
    case 'admin_password_changed': return { subject: "An administrator's password was changed", body: `The password for an administrator account was changed and it was signed out everywhere. ${wait}`, ignore: CHECK_ADMINS };
    case 'admin_access_given': case 'admin_access_removed': {
      const given = kind === 'admin_access_given', whose = detail.audience === 'account' ? 'your' : 'a', area = detail.access || detail.role ? `Access: ${detail.access ?? detail.role}` : `Area: ${areas[String(detail.scope)] ?? 'CRIMFIG'}`;
      const until = given && detail.expiresAt ? ` It ends on ${String(detail.expiresAt).slice(0, 10)}.` : '';
      const what = detail.role ? 'Staff access' : 'Administrator access';
      return { subject: `${what} was ${given ? 'given' : 'removed'}`,
        body: `${what} was ${given ? 'given to' : 'removed from'} ${whose} CRIMFIG account. ${area}.${until}`,
        ignore: whose === 'your' ? 'If you did not expect this, contact support right away.' : CHECK_ADMINS };
    }
    case 'two_step_on': return { subject: 'Two-step sign-in is on', body: 'An authenticator app was set up for your CRIMFIG account. It can approve withdrawals after 48 hours.', ignore: NOT_YOU };
    case 'two_step_off': return { subject: 'Two-step sign-in is off', body: 'The authenticator app was removed from your CRIMFIG account.', ignore: NOT_YOU };
    case 'two_step_reset': return { subject: 'Your two-step sign-in was reset', body: 'An administrator reset two-step sign-in for your account and signed you out everywhere. Sign in with your password.', ignore: NOT_YOU };
    case 'admin_two_step_on': return { subject: 'An administrator set up an authenticator app', body: 'An authenticator app was set up for an administrator account. It can approve withdrawals after 48 hours.', ignore: CHECK_ADMINS };
    case 'admin_two_step_off': return { subject: 'An administrator removed their authenticator app', body: 'An authenticator app was removed from an administrator account.', ignore: CHECK_ADMINS };
    case 'admin_two_step_reset': return { subject: "An administrator's authenticator app was reset", body: 'Two-step sign-in was reset for an administrator account.', ignore: CHECK_ADMINS };
    case 'bank_added': return { subject: 'A bank account was added', body: `This bank account was added to your CRIMFIG account: ${bank}. You can withdraw to it after 24 hours.`, ignore: NOT_YOU };
    case 'bank_removed': return { subject: 'A bank account was removed', body: `This bank account was removed from your CRIMFIG account: ${bank}.`, ignore: NOT_YOU };
    case 'withdrawal_received': return { subject: 'We received your withdrawal request', body: `You asked to withdraw ${amount} to the bank account ending ${detail.bankEnding}. We will email you when it is sent. You can cancel it in Billing until then.`, ignore: NOT_YOU };
    case 'withdrawal_sent': return { subject: 'Your withdrawal is on its way', body: `Your withdrawal of ${amount} was approved and sent to your bank.` };
    case 'withdrawal_paid': return { subject: 'Your withdrawal was paid', body: `Your withdrawal of ${amount} was paid to your bank account.` };
    case 'withdrawal_refused': return { subject: 'Your withdrawal was not approved', body: `Your withdrawal of ${amount} was not approved. The money is back in your CRIMFIG wallet. Contact support if you have questions.` };
    case 'withdrawal_returned': return { subject: 'Your withdrawal was returned', body: `The withdrawal could not be completed, so ${amount} is back in your CRIMFIG wallet. Check your bank account details before you try again.` };
    case 'withdrawal_confirm_again': return { subject: 'Confirm your withdrawal again', body: `The CRIMFIG rate or the amount you will receive changed since you asked to withdraw ${amount}. Open Billing to confirm the new amount or cancel the request.` };
    case 'rate_problem': return { subject: 'Payments and withdrawals are paused', body: `${ratePauses[String(detail.reason)] ?? 'There is no usable rate.'} New payments and withdrawals are paused until a good rate arrives or a Platform Admin enters one on the Security page in Billing and another approves it.` };
    case 'rate_approval_needed': return { subject: 'A CRIMFIG rate is waiting for your approval', body: `A Platform Admin entered a market rate of ₦${Number(detail.rate).toFixed(2)} for $1.${detail.previousRate ? ` The last rate was ₦${Number(detail.previousRate).toFixed(2)}.` : ''} It is not used until another Platform Admin approves it on the Security page in Billing. If nobody does within 24 hours, it ends. Payments and withdrawals may be paused until then.`, ignore: CHECK_ADMINS };
    case 'rate_set_by_hand': return { subject: 'The CRIMFIG rate was set by hand', body: `Two Platform Admins set the market rate for $1 to ₦${Number(detail.rate).toFixed(2)}.${detail.previousRate ? ` The last rate was ₦${Number(detail.previousRate).toFixed(2)}.` : ''} The next good automatic rate replaces it. The Security page in Billing shows who entered and approved it.`, ignore: CHECK_ADMINS };
    case 'rate_check_failed': return { subject: 'A CRIMFIG rate check failed', body: `${ratePauses[String(detail.reason)] ?? 'The newest rate could not be used.'} Failed at: ${String(detail.failedAt).replace('T', ' ').replace('Z', ' UTC')}. The last good rate stays in use until it is 5 days old.`, code: String(detail.stack ?? '') };
    case 'dispute_opened': return { subject: 'A card payment was disputed', body: `Paystack reported a dispute on payment ${detail.reference}. ${detail.held ? 'Withdrawals for that account are stopped. Check the dispute, then decide on the Security page in Billing.' : 'It does not match a CRIMFIG account, so nothing was stopped. Check it in Paystack.'}` };
    case 'dispute_closed': return { subject: 'A payment dispute was closed', body: `Paystack closed the dispute on payment ${detail.reference}. Result: ${detail.resolution}. Withdrawals for that account stay stopped until an administrator allows them again.` };
    case 'withdrawals_held': return { subject: 'Your withdrawals are paused', body: 'A payment to your CRIMFIG wallet was disputed with the bank, so withdrawals are paused while we check it. Contact support if you have questions.' };
    case 'withdrawals_released': return { subject: 'You can withdraw again', body: 'We finished our check, and withdrawals are open again on your CRIMFIG account.' };
    case 'card_return_received': return { subject: 'We received your card return request', body: `You asked us to return ${amount} to the card that paid it. We will email you when it is sent. You can cancel it in Billing until then.`, ignore: NOT_YOU };
    case 'card_return_needed': return { subject: 'A card return needs your approval', body: `A request to return ${amount} to a card is waiting. Open Withdrawals in the Billing administration console.` };
    case 'card_return_sent': return { subject: 'Your card return was sent', body: `${amount} was returned to the card that paid it, less the card fee. Your bank may take up to 10 working days to show it.` };
    case 'card_return_failed': return { subject: 'Your card return did not go through', body: `The return could not be completed, so ${amount} is back in your CRIMFIG wallet. Contact support if it happens again.` };
    case 'card_return_refused': return { subject: 'Your card return was not approved', body: `Your request to return ${amount} to your card was not approved. The money is back in your CRIMFIG wallet. Contact support if you have questions.` };
    // PLAN-0234. People never read how rewards are paid for. Only administrators do.
    case 'reward_ready': return { subject: 'Your ad credit is ready to claim', body: `You can claim your ad credit now. We keep your place for ${Number(detail.days)} days.`, link: { label: 'Claim your ad credit', path: '/advertiser/rewards' } };
    case 'reward_change_needed': return { subject: 'A reward change needs your approval', body: `A Platform Admin asked to change the reward pots. Look at the old and new numbers, then approve or refuse it. It ends after ${Number(detail.days)} days.`, ignore: CHECK_ADMINS, link: { label: 'Open the request', path: '/admin/rewards/controls' } };
    case 'reward_pots_low': return { subject: 'A reward pot needs attention', body: String(detail.summary), link: { label: 'Open reward money', path: '/admin/rewards/controls' } };
    case 'reward_refills_changed': return { subject: `Reward refills were ${detail.state === 'paused' ? 'paused' : 'started'}`, body: `A Platform Admin ${detail.state === 'paused' ? 'paused' : 'started'} automatic refills. Pot: ${detail.pot}.`, ignore: CHECK_ADMINS, link: { label: 'Open reward money', path: '/admin/rewards/controls' } };
    case 'computer_waiting': return { subject: 'An approval device is waiting for you', body: `${detail.requester} asked to register a device for approving withdrawals. Ask them for the last 8 characters of its key ID, by call or in a chat you trust. Then open Security in the Billing administration console.`, ignore: 'If they did not ask for this, refuse it and check the administrator list right away.' };
    case 'computer_refused': return { subject: 'Your approval device was not approved', body: 'Your request to register a device was refused. You can ask again on the Security page in the Billing administration console.', ignore: 'If you did not ask for this, change your password and tell the other administrators right away.' };
    case 'computer_expired': return { subject: 'Your approval device request ended', body: 'No administrator decided within 3 days. You can ask again on the Security page in the Billing administration console.' };
    case 'computer_failed': return { subject: 'Your approval device could not be registered', body: 'The request was approved, but the device could not be registered. Ask again on the Security page in the Billing administration console.' };
    case 'approval_needed': return { subject: 'A withdrawal needs your approval', body: `A request to withdraw ${amount} is waiting. Open Withdrawals in the Billing administration console.` };
    case 'approval_reminder': return { subject: 'Withdrawals are still waiting', body: `${detail.count} withdrawal request${detail.count === 1 ? ' has' : 's have'} waited more than 24 hours. Open Withdrawals in the Billing administration console.` };
    case 'deletion_received': return { subject: 'We received your request to delete your account', body: `We will check your request and finish it by ${String(detail.dueAt).slice(0, 10)}. Until then you can cancel it in your profile.`,
      ignore: 'If this was not you, cancel the request and change your password right away.', link: { label: 'Open your profile', path: '/profile', site: 'auth' } };
    case 'deletion_refused': return { subject: 'Your account was not deleted', body: `We could not delete your CRIMFIG account.${reason} Contact support if you have questions.`, link: { label: 'Contact support', path: '/support', site: 'auth' } };
    case 'deletion_due': return { subject: 'An account deletion request is due soon', body: `A request to delete an account must be finished by ${String(detail.dueAt).slice(0, 10)}.`, link: { label: 'Open the request', path: `/admin/deletions/${detail.caseId}`, site: 'auth' } };
    case 'deletion_done': return { subject: 'Your account is closed', body: 'Your CRIMFIG account is closed and your personal data is being deleted. We keep payment records for as long as the law requires. This is our last email to this address about your account.' };
    case 'deletion_recorded': return { subject: 'An account was deleted', body: `Account ID: ${detail.accountId}. Keep this email. If a backup is ever restored, delete this account again.` };
    case 'withdrawal_checks_stopped': return { subject: 'Withdrawal safety checks have stopped', body: 'The withdrawal safety checks have not reported for over 10 minutes. No withdrawal is sent until they work again. Check the financial worker service.' };
    case 'review_requested': {
      const ads = Number(detail.newAds) || 0, link = { label: 'Open the review', path: `/admin/moderation?submission=${detail.submissionId}` };
      return ads ? { subject: ads === 1 ? 'A new ad is waiting for review' : 'New ads are waiting for review', body: `${ads} new ${ads === 1 ? 'ad' : 'ads'} in the running campaign "${detail.title}" ${ads === 1 ? 'is' : 'are'} waiting for review.`, link }
        : { subject: 'A campaign is waiting for review', body: `The campaign "${detail.title}" was submitted and is waiting for review.`, link };
    }
    case 'new_ads_reviewed': {
      const approved = Number(detail.approvedAds) || 0, refused = Number(detail.rejectedAds) || 0, count = (n: number) => `${n} new ${n === 1 ? 'ad was' : 'ads were'}`;
      return { subject: approved ? (refused ? 'We reviewed your new ads' : approved === 1 ? 'Your new ad was approved' : 'Your new ads were approved') : refused === 1 ? 'Your new ad was not approved' : 'Your new ads were not approved',
        body: [`Campaign: "${detail.title}".`, approved && `${count(approved)} approved and can show while the campaign is on.`, refused && `${count(refused)} not approved. Open the campaign to see why.`].filter(Boolean).join(' '),
        link: { label: 'Open your campaign', path: campaign } };
    }
    case 'campaign_approved': {
      const refused = Number(detail.rejectedAds) || 0;
      return { subject: 'Your campaign was approved', body: `Your campaign "${detail.title}" was approved. Its approved ads can show from its start date.${
        refused ? ` ${refused} ${refused === 1 ? 'ad was' : 'ads were'} not approved. Open the campaign to see why.` : ''}`, link: { label: 'Open your campaign', path: campaign } };
    }
    case 'campaign_rejected': return { subject: 'Your campaign was not approved', body: `Your campaign "${detail.title}" was not approved, so it is not running.${reason} Open it to see what to fix, then submit it again.`,
      link: { label: 'Fix your campaign', path: campaign } };
    case 'website_approved': return { subject: 'Your website was approved', body: `${detail.domain} was approved for paid ads. Paid ads can show in every active ad slot that has your ad code.`, link: { label: 'Open your website', path: website } };
    case 'website_rejected': return { subject: 'Your website was not approved', body: `${detail.domain} was not approved for paid ads.${reason} Fix this on your website, then ask for approval again.`, link: { label: 'Open your website', path: website } };
    case 'political_ads_notice': {
      const from = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${detail.startsOn}T00:00:00Z`));
      return { subject: 'Political ads are coming to CRIMFIG', body: `From ${from}, ads about elections, parties and politicians may show on your websites. Don't want them? Turn them off in one tap. Your other ads will carry on.`,
        link: { label: 'Choose now', path: '/publisher/websites/political-ads' } };
    }
    case 'website_proof_lost': return { subject: 'We can no longer confirm your website', body: `We could not find the proof that you own ${detail.domain}, so paid ads have stopped there. Put the CRIMFIG tag or DNS record back, then check it again.`,
      link: { label: 'Confirm your website', path: `${website}#ownership-verification` } };
  }
}
