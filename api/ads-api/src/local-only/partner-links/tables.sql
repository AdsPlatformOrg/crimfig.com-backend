-- Partner links, PLAN-0217 phase 2. Local only: not a migration, and never run by a release.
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
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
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

-- Openings pay nothing. No address or device details are kept.
CREATE TABLE IF NOT EXISTS partner_links.openings (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  link_id uuid NOT NULL REFERENCES partner_links.links(id) ON DELETE CASCADE,
  automated boolean NOT NULL,
  opened_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS openings_link_idx ON partner_links.openings (link_id, opened_at);
