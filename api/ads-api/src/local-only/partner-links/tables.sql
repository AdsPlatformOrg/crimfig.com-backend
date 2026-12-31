-- Partner links, PLAN-0217 phase 2. Local only: not a migration, and never run by a release.
-- try-it.cjs creates these on a throwaway database on this computer.
CREATE SCHEMA IF NOT EXISTS partner_links;

CREATE TABLE IF NOT EXISTS partner_links.offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id uuid NOT NULL UNIQUE REFERENCES public.ads_campaigns(id) ON DELETE CASCADE,
  -- The approved ad whose page partners send people to. The address itself is never copied or typed in.
  creative_id uuid NOT NULL REFERENCES public.ads_creatives(id) ON DELETE CASCADE,
  conversion_type text NOT NULL CHECK (conversion_type IN ('sale', 'signup')),
  commission_usd_cents integer NOT NULL CHECK (commission_usd_cents > 0),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- No birth date, ID number or name is kept.
CREATE TABLE IF NOT EXISTS partner_links.partners (
  user_id uuid PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  id_check text NOT NULL CHECK (id_check IN ('passed', 'failed')),
  provider text NOT NULL CHECK (provider = 'test'),
  promised_labels_at timestamptz NOT NULL,
  checked_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS partner_links.links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  offer_id uuid NOT NULL REFERENCES partner_links.offers(id) ON DELETE CASCADE,
  partner_id uuid NOT NULL REFERENCES partner_links.partners(user_id) ON DELETE CASCADE,
  code text NOT NULL UNIQUE CHECK (length(code) = 22),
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
