-- Partner links, PLAN-0217 phases 2 and 3. Local only: not a migration, and never run by a release.
-- try-it.cjs creates these on a throwaway database on this computer.
CREATE SCHEMA IF NOT EXISTS partner_links;

CREATE TABLE IF NOT EXISTS partner_links.offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id uuid NOT NULL UNIQUE REFERENCES public.ads_campaigns(id) ON DELETE CASCADE,
  -- The approved ad whose page partners send people to. The address itself is never copied or typed in.
  creative_id uuid NOT NULL REFERENCES public.ads_creatives(id) ON DELETE CASCADE,
  -- What the advertiser pays for, in their own words, such as "paid order" or "first subscription".
  conversion text NOT NULL CHECK (length(conversion) BETWEEN 3 AND 60),
  commission_usd_cents integer NOT NULL CHECK (commission_usd_cents > 0),
  daily_limit_usd_cents integer NOT NULL CHECK (daily_limit_usd_cents >= commission_usd_cents),
  return_days integer NOT NULL CHECK (return_days BETWEEN 0 AND 180),
  -- Where results come from: the advertiser's website, their app, or both.
  sources text[] NOT NULL CHECK (cardinality(sources) > 0 AND sources <@ ARRAY['website', 'app']),
  active boolean NOT NULL DEFAULT false,
  started_at timestamptz,
  -- Encrypted. The advertiser's server signs each result with it.
  signing_key text,
  -- The page each source last passed a test on.
  website_tested_page text,
  app_tested_page text,
  problem text,
  problem_by text CHECK (problem_by IN ('system', 'staff')),
  problem_staff_id uuid REFERENCES public.users(id),
  bad_reports integer NOT NULL DEFAULT 0,
  unsigned_reports integer NOT NULL DEFAULT 0,
  last_result_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((problem IS NULL) = (problem_by IS NULL)),
  CHECK (NOT (active AND problem IS NOT NULL))
);

-- Pretend money. Real wallets, budgets and payments are never touched.
CREATE TABLE IF NOT EXISTS partner_links.test_money (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  offer_id uuid NOT NULL REFERENCES partner_links.offers(id) ON DELETE CASCADE,
  usd_cents integer NOT NULL CHECK (usd_cents > 0),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS partner_links.tracking_tests (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  offer_id uuid NOT NULL REFERENCES partner_links.offers(id) ON DELETE CASCADE,
  source text NOT NULL CHECK (source IN ('website', 'app')),
  code text NOT NULL UNIQUE,
  page text NOT NULL,
  passed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Name, birth date and ID number are kept only inside `details`, encrypted, for staff to check.
CREATE TABLE IF NOT EXISTS partner_links.partners (
  user_id uuid PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  id_check text NOT NULL CHECK (id_check IN ('waiting', 'passed', 'failed')),
  -- Changes each time details are sent, so staff can never decide on details they have not seen.
  submission_id uuid NOT NULL DEFAULT gen_random_uuid(),
  details text NOT NULL,
  -- A keyed code of the ID, used to spot one ID on two accounts without reading it.
  id_fingerprint text NOT NULL,
  -- Shown to the person when the check did not pass.
  reason text,
  promised_labels_at timestamptz NOT NULL,
  submitted_at timestamptz NOT NULL DEFAULT now()
);
-- One person, one partner account.
CREATE UNIQUE INDEX IF NOT EXISTS partners_one_id_idx ON partner_links.partners (id_fingerprint) WHERE id_check = 'passed';

-- Who sent, looked at or decided on someone's details. Never holds the details.
CREATE TABLE IF NOT EXISTS partner_links.id_check_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  partner_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  submission_id uuid NOT NULL,
  actor_id uuid NOT NULL REFERENCES public.users(id),
  action text NOT NULL CHECK (action IN ('sent', 'viewed', 'passed', 'failed')),
  reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS partner_links.links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  offer_id uuid NOT NULL REFERENCES partner_links.offers(id) ON DELETE CASCADE,
  partner_id uuid NOT NULL REFERENCES partner_links.partners(user_id) ON DELETE CASCADE,
  -- Starts at 8 characters. New codes get longer only when short ones start to run out.
  code text NOT NULL UNIQUE CHECK (length(code) BETWEEN 8 AND 16),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (offer_id, partner_id)
);

-- Visits pay nothing. No address or device details are kept.
CREATE TABLE IF NOT EXISTS partner_links.visits (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  link_id uuid NOT NULL REFERENCES partner_links.links(id) ON DELETE CASCADE,
  automated boolean NOT NULL,
  -- The code and the terms at that moment, so a later change cannot lower what a partner earns. Bots get none.
  code text UNIQUE,
  conversion text,
  commission_usd_cents integer,
  hold_days integer,
  opened_at timestamptz NOT NULL DEFAULT now(),
  CHECK (automated OR (code IS NOT NULL AND conversion IS NOT NULL AND commission_usd_cents > 0 AND hold_days >= 30))
);
CREATE INDEX IF NOT EXISTS visits_link_idx ON partner_links.visits (link_id, opened_at);

CREATE TABLE IF NOT EXISTS partner_links.results (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  offer_id uuid NOT NULL REFERENCES partner_links.offers(id),
  partner_id uuid NOT NULL REFERENCES public.users(id),
  visit_id bigint NOT NULL REFERENCES partner_links.visits(id),
  -- The advertiser's own order or event number. It can pay only once.
  external_id text NOT NULL,
  source text NOT NULL,
  conversion text NOT NULL,
  commission_usd_cents integer NOT NULL CHECK (commission_usd_cents > 0),
  partner_usd_cents integer NOT NULL CHECK (partner_usd_cents BETWEEN 0 AND commission_usd_cents),
  status text NOT NULL CHECK (status IN ('held', 'waiting_for_money', 'released', 'cancelled', 'refunded', 'refused')),
  reason text,
  happened_at timestamptz NOT NULL,
  hold_until timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  released_at timestamptz,
  UNIQUE (offer_id, external_id)
);
CREATE INDEX IF NOT EXISTS results_partner_idx ON partner_links.results (partner_id, received_at);

-- Every change to a result, in order.
CREATE TABLE IF NOT EXISTS partner_links.result_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  result_id uuid NOT NULL REFERENCES partner_links.results(id),
  status text NOT NULL,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);
