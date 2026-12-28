import { sql, type SQL } from 'drizzle-orm';

/** PLAN-0190: true when the click was never held for review, or a person approved it. */
export const notHeldForReview = (eventId: SQL): SQL => sql`NOT EXISTS (SELECT 1 FROM ads_click_hold_events held
  JOIN ads_click_quarantine_cohorts review ON review.id = held.cohort_id
  WHERE held.event_id = ${eventId} AND review.status <> 'approved')`;
