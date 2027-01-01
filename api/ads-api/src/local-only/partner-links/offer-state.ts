import { sql } from 'drizzle-orm';

/** Partners can send people to a campaign only while it runs exactly as it was approved. */
export const RUNNING = sql`c.status = 'active' AND c.moderation_status = 'approved' AND c.current_submission_id IS NOT NULL
  AND c.current_submission_id = c.approved_submission_id AND c.content_revision = c.approved_revision AND c.submission_intent_id IS NULL`;
export const APPROVED_AD = sql`cr.status = 'active' AND cr.review_status = 'approved'`;

/** Pretend money still free in an offer. Results that wait for money are not counted until they get it. */
export const MONEY_LEFT = sql`((SELECT coalesce(sum(m.usd_cents), 0) FROM partner_links.test_money m WHERE m.offer_id = o.id)
  - (SELECT coalesce(sum(r.commission_usd_cents), 0) FROM partner_links.results r WHERE r.offer_id = o.id AND r.status IN ('held', 'released')))::int`;
const USED_TODAY = sql`(SELECT coalesce(sum(r.commission_usd_cents), 0) FROM partner_links.results r WHERE r.offer_id = o.id AND r.status <> 'refused'
  AND r.received_at >= date_trunc('day', now() AT TIME ZONE 'Africa/Lagos') AT TIME ZONE 'Africa/Lagos')::int`;
/** Each place that sends results passed a test on the page partners send people to now. */
export const TESTED = sql`((NOT 'website' = ANY(o.sources) OR o.website_tested_page IS NOT DISTINCT FROM cr.destination_url)
  AND (NOT 'app' = ANY(o.sources) OR o.app_tested_page IS NOT DISTINCT FROM cr.destination_url))`;
export const HAS_MONEY = sql`(${MONEY_LEFT} >= o.commission_usd_cents)`;
export const UNDER_DAILY_LIMIT = sql`(${USED_TODAY} + o.commission_usd_cents <= o.daily_limit_usd_cents)`;

/** New visits are taken only when a result could be counted and paid for. */
export const AVAILABLE = sql`(o.active AND ${RUNNING} AND ${APPROVED_AD} AND o.problem IS NULL AND ${TESTED} AND ${HAS_MONEY} AND ${UNDER_DAILY_LIMIT})`;

export const TRACKING_COLUMNS = sql`${TESTED} AS tested, o.signing_key IS NOT NULL AS "hasKey", o.problem, o.problem_by AS "problemBy", o.bad_reports AS "badReports",
  o.unsigned_reports AS "unsignedReports", (SELECT count(*)::int FROM partner_links.visits v JOIN partner_links.links vl ON vl.id = v.link_id
    WHERE vl.offer_id = o.id AND NOT v.automated AND v.opened_at > greatest(o.last_result_at, o.started_at)) AS "quietVisits"`;

export type TrackingStatus = 'not_set_up' | 'working' | 'check' | 'problem';
/** Placeholders for local tests. The real values are set outside this public code before opening. */
const quietVisits = () => Number(process.env.PARTNER_QUIET_VISITS) || 20;
export const BAD_REPORTS_BEFORE_STOP = 3;

/** One plain answer for the advertiser, partners and staff. "Check" is a warning, never proof of cheating. */
export function tracking(row: { tested: boolean; problem: string | null; badReports: number; unsignedReports: number; quietVisits: number }): { status: TrackingStatus; message: string } {
  if (row.problem) return { status: 'problem', message: row.problem };
  if (!row.tested) return { status: 'not_set_up', message: 'A test result has not arrived yet.' };
  if (row.badReports) return { status: 'check', message: 'The last result had a mistake and was not counted.' };
  if (row.unsignedReports) return { status: 'check', message: 'Some results arrived with a wrong key or time and were not counted.' };
  if (row.quietVisits >= quietVisits()) return { status: 'check', message: `${row.quietVisits} visits and no result since the last one.` };
  return { status: 'working', message: 'Results are arriving correctly.' };
}
