import { sql } from 'drizzle-orm';
import {
  FRAUD_CLICK_DEDUPE_WINDOW_MS,
  FRAUD_MAX_HOURLY_IP_CLICKS,
  FRAUD_MAX_HOURLY_IP_IMPRESSIONS,
  FRAUD_PAID_CLICK_WINDOW_MS,
  FRAUD_REASON_CODES,
} from './fraud.constants';

const HOUR_MS = 60 * 60 * 1000;
const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

export interface VisitorEvent {
  type: 'click' | 'render' | 'impression' | 'viewable_impression';
  keyedIpHash: string;
  websiteId: string | null;
  placementId: string | null;
  /** Set only for clicks the advertiser pays for. */
  paidClickCampaignId?: string | null;
  occurredAt: Date;
}

/**
 * PLAN-0190: limits per IP address and website, counted from saved events so they
 * survive restarts and are shared by every server. Returns why the event cannot be
 * paid, or null. Must run in the transaction that saves the event: the lock makes
 * simultaneous events from one IP address on one website wait for each other.
 */
export async function visitorLimitReason(tx: any, event: VisitorEvent): Promise<string | null> {
  const place = event.websiteId ?? event.placementId ?? 'none';
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`ad-visitor:${event.keyedIpHash}:${place}`},0))`);
  const at = event.occurredAt.getTime();
  const since = (ms: number) => new Date(at - ms).toISOString();
  const until = (ms: number) => new Date(at + ms).toISOString();
  const sameVisitor = sql`i.keyed_ip_hash = ${event.keyedIpHash} AND i.type = ${event.type}::ads_interaction_type AND i.is_valid AND ${
    event.websiteId
      ? sql`i.website_id = ${event.websiteId}::uuid`
      : sql`i.website_id IS NULL AND i.placement_id IS NOT DISTINCT FROM ${event.placementId}::uuid`
  }`;

  if (event.type !== 'click') {
    const seen = await tx.execute(sql`SELECT count(*)::int AS count FROM ads_interactions i
      WHERE ${sameVisitor} AND i.created_at > ${since(HOUR_MS)}::timestamptz`);
    return Number(rowsOf(seen)[0]?.count ?? 0) >= FRAUD_MAX_HOURLY_IP_IMPRESSIONS ? FRAUD_REASON_CODES.IP_RATE_IMP : null;
  }

  if (event.paidClickCampaignId) {
    // Look both ways in time: a click recovered late must not be paid beside a newer one.
    const paid = await tx.execute(sql`SELECT 1 FROM ads_interactions i JOIN ads_serves s ON s.id = i.serve_id
      WHERE ${sameVisitor} AND s.campaign_id = ${event.paidClickCampaignId}::uuid
        AND i.created_at > ${since(FRAUD_PAID_CLICK_WINDOW_MS)}::timestamptz
        AND i.created_at < ${until(FRAUD_PAID_CLICK_WINDOW_MS)}::timestamptz LIMIT 1`);
    if (rowsOf(paid).length) return FRAUD_REASON_CODES.SAME_NETWORK_CLICK;
  }

  const recent = await tx.execute(sql`SELECT count(*)::int AS count,
      count(*) FILTER (WHERE i.created_at > ${since(FRAUD_CLICK_DEDUPE_WINDOW_MS)}::timestamptz)::int AS just_now
    FROM ads_interactions i WHERE ${sameVisitor} AND i.created_at > ${since(HOUR_MS)}::timestamptz`);
  const counts = rowsOf(recent)[0];
  if (Number(counts?.just_now ?? 0) > 0) return FRAUD_REASON_CODES.DUP_CLICK;
  return Number(counts?.count ?? 0) >= FRAUD_MAX_HOURLY_IP_CLICKS ? FRAUD_REASON_CODES.IP_RATE_CLK : null;
}

/** Counted views from this IP address on this website in the last hour, up to the limit. */
export async function recentVisitorViews(db: any, keyedIpHash: string, websiteId: string): Promise<number> {
  const result = await db.execute(sql`SELECT count(*)::int AS count FROM (SELECT 1 FROM ads_interactions i
    WHERE i.keyed_ip_hash = ${keyedIpHash} AND i.website_id = ${websiteId}::uuid AND i.type = 'impression' AND i.is_valid
      AND i.created_at > now() - interval '1 hour' LIMIT ${FRAUD_MAX_HOURLY_IP_IMPRESSIONS}) recent`);
  return Number(rowsOf(result)[0]?.count ?? 0);
}
