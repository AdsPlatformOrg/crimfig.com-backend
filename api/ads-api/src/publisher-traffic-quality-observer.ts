import { sql } from 'drizzle-orm';
import {
  assessPublisherTrafficQuality,
  type AcquisitionSourceClass,
  type PublisherCohortMetrics,
} from './modules/delivery/traffic-quality-policy';

const HOUR_MS = 60 * 60 * 1000;
const rowsOf = (result: any): any[] => result?.rows ?? result ?? [];

export interface PublisherTrafficObservationSummary {
  assessedCohorts: number;
  /** Websites whose clicks look suspicious in this window. */
  flagged: number;
  /** Clicks newly held for a person to review. */
  heldClicks: number;
}

/** A website's usual share of visitors who click, kept within bounds so a site cannot train itself into a high rate. */
const BASELINE = { floor: 0.02, ceiling: 0.1, minVisitors: 100 };

async function readMetrics(tx: any, site: { promoter_id: string; website_id: string }, startAt: Date, endAt: Date): Promise<PublisherCohortMetrics> {
  const start = startAt.toISOString(), end = endAt.toISOString();
  // Clicks that arrive as known bots are already refused, so they are left out here.
  const result = await tx.execute(sql`
    WITH events AS (
      SELECT i.id, i.type, i.serve_id, i.created_at, i.keyed_ip_hash, i.invalid_reason, s.campaign_id, s.served_at,
        COALESCE(s.cpc_visitor_key, i.keyed_ip_hash, i.id::text) AS visitor,
        COALESCE(substring(i.actor_ip from '^([0-9]+[.][0-9]+[.][0-9]+)[.]'),
          substring(i.actor_ip from '^([0-9a-fA-F]*:[0-9a-fA-F]*:[0-9a-fA-F]*)'), i.actor_ip) AS network
      FROM ads_interactions i JOIN ads_serves s ON s.id = i.serve_id
      WHERE i.website_id = ${site.website_id}::uuid AND i.promoter_id = ${site.promoter_id}::uuid
        AND i.created_at >= ${start}::timestamptz AND i.created_at <= ${end}::timestamptz AND s.inventory_class = 'paid'
    ), clicks AS (
      SELECT * FROM events WHERE type = 'click' AND invalid_reason IS DISTINCT FROM 'BOT_UA'
    ), clickers AS (
      SELECT visitor, min(created_at) AS first_at FROM clicks GROUP BY visitor
    ), arrivals AS (
      SELECT visitor, min(created_at) AS first_at FROM events GROUP BY visitor
    ), pairs AS (
      SELECT campaign_id, visitor, count(*) AS clicks FROM clicks GROUP BY campaign_id, visitor
    ), campaigns AS (
      SELECT campaign_id, count(*) AS visitors FROM pairs GROUP BY campaign_id
    ), sources AS (
      SELECT c.id, max(e.acquisition_source_class) AS source FROM clicks c
      JOIN ads_interactions e ON e.serve_id = c.serve_id GROUP BY c.id
    ), timing AS (
      SELECT extract(epoch FROM c.created_at - COALESCE((SELECT min(e.created_at) FROM events e
        WHERE e.serve_id = c.serve_id AND e.type IN ('render', 'impression')), c.served_at)) * 1000 AS ms FROM clicks c
    ), networks AS (
      SELECT network, count(DISTINCT keyed_ip_hash) AS ips FROM clicks WHERE network IS NOT NULL GROUP BY network
    )
    SELECT (SELECT count(DISTINCT visitor) FROM events)::int AS visitors,
      (SELECT count(DISTINCT keyed_ip_hash) FROM events)::int AS ips,
      (SELECT count(*) FROM clicks)::int AS clicks,
      (SELECT count(*) FROM clickers)::int AS clicking_visitors,
      (SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY ms) FROM timing) AS median_ms,
      (SELECT max(n) FROM (SELECT count(*) OVER (ORDER BY first_at RANGE BETWEEN CURRENT ROW AND interval '2 minutes' FOLLOWING) AS n FROM clickers) b)::int AS click_burst,
      (SELECT max(n) FROM (SELECT count(*) OVER (ORDER BY first_at RANGE BETWEEN CURRENT ROW AND interval '2 minutes' FOLLOWING) AS n FROM arrivals) b)::int AS arrival_burst,
      (SELECT source FROM sources WHERE source IS NOT NULL AND source <> 'direct_or_unknown' GROUP BY source ORDER BY count(*) DESC, source LIMIT 1) AS source,
      (SELECT count(*) FROM sources WHERE source IS NOT NULL AND source <> 'direct_or_unknown' GROUP BY source ORDER BY count(*) DESC, source LIMIT 1)::int AS source_clicks,
      (SELECT max(ips) FROM networks)::int AS top_network_ips, (SELECT sum(ips) FROM networks)::int AS network_ips,
      (SELECT COALESCE(sum(clicks - 1), 0) FROM pairs)::int AS repeats,
      (SELECT max(visitors) FROM campaigns)::int AS top_campaign_visitors,
      (SELECT count(*) FROM campaigns WHERE visitors * 2 >= (SELECT count(*) FROM clickers))::int AS swept_campaigns,
      (SELECT count(DISTINCT d.id) FROM ads_disputes d WHERE d.role = 'advertiser' AND d.status IN ('open', 'under_review', 'resolved_upheld')
        AND d.campaign_id IN (SELECT campaign_id FROM campaigns) AND d.period_from <= ${end}::timestamptz AND d.period_to >= ${start}::timestamptz)::int AS disputes`);
  const now = rowsOf(result)[0];
  const past = rowsOf(await tx.execute(sql`
    SELECT count(DISTINCT COALESCE(s.cpc_visitor_key, i.keyed_ip_hash, i.id::text))::int AS visitors,
      count(DISTINCT COALESCE(s.cpc_visitor_key, i.keyed_ip_hash, i.id::text)) FILTER (WHERE i.type = 'click' AND i.is_valid)::int AS clickers
    FROM ads_interactions i JOIN ads_serves s ON s.id = i.serve_id
    WHERE i.website_id = ${site.website_id}::uuid AND i.promoter_id = ${site.promoter_id}::uuid AND s.inventory_class = 'paid'
      AND i.created_at >= ${new Date(startAt.getTime() - 7 * 24 * HOUR_MS).toISOString()}::timestamptz AND i.created_at < ${start}::timestamptz`))[0];

  const num = (value: unknown) => Number(value ?? 0);
  const share = (part: unknown, whole: unknown) => (num(whole) > 0 ? num(part) / num(whole) : 0);
  const usual = num(past.visitors) >= BASELINE.minVisitors ? share(past.clickers, past.visitors) : BASELINE.floor;
  const clickers = num(now.clicking_visitors);
  // When the visitors themselves all arrived together, clicks arriving together says nothing extra.
  const arrivedTogether = share(now.arrival_burst, now.visitors) >= 0.6;
  return {
    promoterId: site.promoter_id,
    websiteId: site.website_id,
    visitorCount: num(now.visitors),
    distinctIpCount: num(now.ips),
    clickCount: num(now.clicks),
    clickingVisitorCount: clickers,
    baselineCtr: Math.min(BASELINE.ceiling, Math.max(BASELINE.floor, usual)),
    medianRenderToClickMs: now.median_ms === null ? null : num(now.median_ms),
    synchronizedBurstRatio: clickers >= 5 && !arrivedTogether ? share(now.click_burst, clickers) : 0,
    dominantSourceShare: share(now.source_clicks, now.clicks),
    dominantSourceClass: (now.source ?? 'direct_or_unknown') as AcquisitionSourceClass,
    asnConcentrationRatio: num(now.network_ips) >= 5 ? share(now.top_network_ips, now.network_ips) : 0,
    continuityRepeatClickCount: num(now.repeats),
    distinctCampaignsClicked: clickers >= 3 ? num(now.swept_campaigns) : 0,
    dominantCampaignShare: share(now.top_campaign_visitors, clickers),
    advertiserDisputeCount: num(now.disputes),
  };
}

/**
 * PLAN-0190: hold the window's paid clicks on a flagged website until a person decides.
 * Unbilled clicks cannot be billed while held. Billed ones cannot be cleared for payout.
 */
async function holdClicks(tx: any, assessmentId: string, site: { promoter_id: string; website_id: string }, startAt: Date, endAt: Date): Promise<number> {
  const clicks = rowsOf(await tx.execute(sql`
    SELECT i.id FROM ads_interactions i JOIN ads_serves s ON s.id = i.serve_id
    WHERE i.website_id = ${site.website_id}::uuid AND i.promoter_id = ${site.promoter_id}::uuid AND i.type = 'click'
      AND i.is_valid AND i.verification_version = 2 AND s.inventory_class = 'paid' AND s.pricing_model = 'cpc'
      AND i.created_at >= ${startAt.toISOString()}::timestamptz AND i.created_at <= ${endAt.toISOString()}::timestamptz
      AND NOT EXISTS (SELECT 1 FROM ads_click_hold_events h WHERE h.event_id = i.id)
      AND NOT EXISTS (SELECT 1 FROM ads_event_assessments a WHERE a.event_id = i.id AND a.outcome = 'invalid')`));
  if (!clicks.length) return 0;
  const open = rowsOf(await tx.execute(sql`SELECT id FROM ads_click_quarantine_cohorts
    WHERE website_id = ${site.website_id}::uuid AND status = 'pending_review' FOR UPDATE`))[0];
  const cohort = open ?? rowsOf(await tx.execute(sql`INSERT INTO ads_click_quarantine_cohorts (assessment_id, promoter_id, website_id)
    VALUES (${assessmentId}::uuid, ${site.promoter_id}::uuid, ${site.website_id}::uuid) RETURNING id`))[0];
  const held = rowsOf(await tx.execute(sql`INSERT INTO ads_click_hold_events (event_id, cohort_id)
    VALUES ${sql.join(clicks.map((click) => sql`(${click.id}::uuid, ${cohort.id}::uuid)`), sql`, `)}
    ON CONFLICT (event_id) DO NOTHING RETURNING event_id`));
  await tx.execute(sql`UPDATE ads_click_quarantine_cohorts SET event_count = event_count + ${held.length} WHERE id = ${cohort.id}::uuid`);
  return held.length;
}

export async function recordPublisherTrafficQualityObservations(
  db: { execute: (query: any) => Promise<any>; transaction: <T>(work: (tx: any) => Promise<T>) => Promise<T> },
  window: { endAt?: Date; hold: boolean },
): Promise<PublisherTrafficObservationSummary> {
  const endAt = window.endAt ?? new Date();
  const startAt = new Date(endAt.getTime() - HOUR_MS);
  const sites = rowsOf(await db.execute(sql`
    SELECT i.promoter_id, i.website_id FROM ads_interactions i JOIN ads_serves s ON s.id = i.serve_id
    WHERE i.type = 'click' AND i.website_id IS NOT NULL AND s.inventory_class = 'paid'
      AND i.created_at >= ${startAt.toISOString()}::timestamptz AND i.created_at <= ${endAt.toISOString()}::timestamptz
    GROUP BY i.promoter_id, i.website_id HAVING count(*) >= 5`));

  const summary: PublisherTrafficObservationSummary = { assessedCohorts: 0, flagged: 0, heldClicks: 0 };
  for (const site of sites) {
    await db.transaction(async (tx) => {
      await tx.execute(sql`set local lock_timeout='5s'`);
      await tx.execute(sql`set local statement_timeout='8s'`);
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`traffic-review:${site.website_id}`},0))`);
      // Clicks a person already approved must not flag the website again.
      const [cleared] = rowsOf(await tx.execute(sql`SELECT max(resolved_at) AS at FROM ads_click_quarantine_cohorts
        WHERE website_id = ${site.website_id}::uuid AND status = 'approved'`));
      const from = cleared?.at && new Date(cleared.at) > startAt ? new Date(cleared.at) : startAt;
      if (from >= endAt) return;
      const metrics = await readMetrics(tx, site, from, endAt);
      const assessment = assessPublisherTrafficQuality(metrics, window.hold ? 'enforced' : 'report_only');
      const [saved] = rowsOf(await tx.execute(sql`INSERT INTO ads_publisher_traffic_assessments (
          promoter_id, website_id, window_start, window_end, visitor_count, distinct_ip_count, click_count, click_to_visit_ratio,
          high_signals, supporting_signals, model_version, enforcement_mode, disposition, would_quarantine_if_enforced
        ) VALUES (${site.promoter_id}::uuid, ${site.website_id}::uuid, ${from.toISOString()}::timestamptz, ${endAt.toISOString()}::timestamptz,
          ${metrics.visitorCount}, ${metrics.distinctIpCount}, ${metrics.clickCount}, ${assessment.clickToVisitRatio},
          ${JSON.stringify(assessment.highSignals)}::jsonb, ${JSON.stringify(assessment.supportingSignals)}::jsonb, ${assessment.modelVersion},
          ${assessment.enforcementMode}, ${assessment.disposition}, ${assessment.wouldQuarantineIfEnforced}) RETURNING id`));
      summary.assessedCohorts += 1;
      if (assessment.wouldQuarantineIfEnforced) summary.flagged += 1;
      if (assessment.disposition === 'quarantined') summary.heldClicks += await holdClicks(tx, saved.id, site, from, endAt);
    });
  }
  return summary;
}
