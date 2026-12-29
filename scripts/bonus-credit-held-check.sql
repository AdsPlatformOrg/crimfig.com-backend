-- Read only. Lists bonus campaigns holding more credit than they should, and bonus campaigns
-- locked by a submission that was refused. Returns IDs and cents only.
-- held_cents:  credit really taken from the advertiser for this campaign and not yet spent
-- shown_cents: what the campaign record says it is holding
SELECT c.id AS campaign_id,
       c.advertiser_id,
       c.status::text AS status,
       c.moderation_status::text AS moderation_status,
       c.budget_usd_cents AS budget_cents,
       c.bonus_spent_cents AS spent_cents,
       coalesce(a.held_cents, 0)::int AS held_cents,
       x.shown_cents::int AS shown_cents,
       greatest(0, coalesce(a.held_cents, 0) - x.shown_cents)::int AS extra_held_cents,
       (s.state IS NOT NULL) AS locked_after_refusal
FROM ads_campaigns c
LEFT JOIN (
  SELECT campaign_id, sum(reserved_cents) AS held_cents
  FROM advertiser_bonus_campaign_allocations GROUP BY campaign_id
) a ON a.campaign_id = c.id
CROSS JOIN LATERAL (
  SELECT CASE WHEN c.is_bonus_delivery THEN greatest(0, c.bonus_reserved_cents - c.bonus_spent_cents) ELSE 0 END AS shown_cents
) x
LEFT JOIN ads_campaign_submissions s
  ON s.id = c.submission_intent_id AND c.is_bonus_delivery
 AND s.state IN ('funding_pending', 'funding_unknown') AND s.created_at < now() - interval '10 minutes'
WHERE coalesce(a.held_cents, 0) > x.shown_cents OR s.state IS NOT NULL
ORDER BY extra_held_cents DESC, c.id;
