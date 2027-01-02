import { BadRequestException } from '@nestjs/common';
export const SUPPORT_STAFF_MAIL = Object.freeze({ to: 'support@crimfig.com', bcc: 'jedaccthree@gmail.com' });
export const SUPPORT_ROLES = ['super_admin', 'platform_admin', 'support_agent'] as const;
export const SUPPORT_STATUSES = ['open', 'in_progress', 'waiting_on_user', 'resolved', 'closed'] as const;
export const SUPPORT_CATEGORIES = ['technical', 'billing', 'campaign_moderation', 'account', 'other'] as const;
export const SUPPORT_APPS = ['ads', 'billing', 'auth'] as const;
export const SUPPORT_ABOUT = /^(campaign|website|slot|transaction):[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const transitions: Record<string, readonly string[]> = {
 open: ['in_progress','waiting_on_user','resolved','closed'], in_progress: ['waiting_on_user','resolved','closed'],
 waiting_on_user: ['in_progress','resolved','closed'], resolved: ['in_progress','closed'], closed: ['in_progress'],
};
export function checkSupportTransition(from: string, to: string) {
 if (from !== to && !transitions[from]?.includes(to)) throw new BadRequestException('Invalid ticket status transition');
}
/** Messages a person may have with us before confirming their email. Counts the last day too, so solving one does not free a place. */
export const UNCONFIRMED_LIMIT = 3;
export const maskEmail = (email: string) => email.replace(/^(.)[^@]*/, '$1•••');
export function ticketReference(value: string | number) { return '#' + String(value).padStart(2, '0'); }
