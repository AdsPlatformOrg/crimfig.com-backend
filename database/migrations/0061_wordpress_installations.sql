CREATE TABLE ads_wordpress_installations (
  website_id uuid PRIMARY KEY REFERENCES ads_promoter_websites(id) ON DELETE CASCADE,
  promoter_id uuid NOT NULL REFERENCES ads_promoters(id) ON DELETE CASCADE,
  pairing_digest text UNIQUE,
  pairing_expires_at timestamptz,
  connection_digest text UNIQUE,
  connected_at timestamptz,
  CHECK ((pairing_digest IS NULL) = (pairing_expires_at IS NULL)),
  CHECK ((connection_digest IS NULL) = (connected_at IS NULL))
);
