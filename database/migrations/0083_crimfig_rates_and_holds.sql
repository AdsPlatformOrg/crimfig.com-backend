-- PLAN-0200: CrimFig buy and sell rates, the order of wallet money rows, dispute holds and card returns.
-- Only new, empty columns and tables, and one wider check. No existing row is changed.
ALTER TYPE exchange_rate_source ADD VALUE IF NOT EXISTS 'monierate';--> statement-breakpoint
ALTER TYPE exchange_rate_source ADD VALUE IF NOT EXISTS 'manual';--> statement-breakpoint
ALTER TABLE billing_exchange_rates
  ADD COLUMN IF NOT EXISTS buy_rate numeric(18, 6),
  ADD COLUMN IF NOT EXISTS sell_rate numeric(18, 6),
  ADD COLUMN IF NOT EXISTS official_rate numeric(18, 6),
  ADD COLUMN IF NOT EXISTS provider_updated_at timestamptz,
  ADD COLUMN IF NOT EXISTS refused_reason text,
  ADD COLUMN IF NOT EXISTS accepted_by uuid REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS requested_by uuid REFERENCES users(id);--> statement-breakpoint
-- The source is compared as text because a new enum value cannot be used in the transaction that adds it.
ALTER TABLE billing_exchange_rates ADD CONSTRAINT billing_exchange_rates_crimfig_check CHECK (
  source::text NOT IN ('monierate', 'manual') OR (provider_updated_at IS NOT NULL AND buy_rate > sell_rate AND sell_rate > 0 AND (source::text <> 'manual' OR (requested_by IS NOT NULL AND accepted_by IS NOT NULL AND requested_by <> accepted_by))));--> statement-breakpoint
-- An authenticator code can now also confirm a rate that is entered or approved by hand.
ALTER TABLE admin_action_confirmations DROP CONSTRAINT IF EXISTS admin_action_confirmations_kind_check;--> statement-breakpoint
ALTER TABLE admin_action_confirmations ADD CONSTRAINT admin_action_confirmations_kind_check CHECK (
  kind IN ('reserve_transfer', 'seed_commitment', 'operating_proceeds', 'switch_on', 'rate_set', 'rate_approve'));--> statement-breakpoint
CREATE INDEX IF NOT EXISTS billing_exchange_rates_source_fetched_idx ON billing_exchange_rates (source, fetched_at DESC);--> statement-breakpoint
-- One row for each paid rate provider, so many visits at once make one request.
CREATE TABLE IF NOT EXISTS billing_rate_checks (
  source text PRIMARY KEY,
  attempted_at timestamptz NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('started', 'saved', 'refused', 'failed'))
);--> statement-breakpoint
-- A rate entered by hand prices nothing until a different administrator approves it. One can wait at a time.
CREATE TABLE IF NOT EXISTS billing_rate_proposals (
  id uuid PRIMARY KEY,
  rate numeric(18, 6) NOT NULL CHECK (rate > 0),
  replaces_rate_id uuid REFERENCES billing_exchange_rates(id),
  official_rate numeric(18, 6),
  large_change boolean NOT NULL,
  status text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'approved', 'cancelled', 'expired', 'overtaken')),
  entered_by uuid NOT NULL REFERENCES users(id),
  entered_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK (expires_at > entered_at),
  decided_by uuid REFERENCES users(id),
  decided_at timestamptz,
  rate_id uuid REFERENCES billing_exchange_rates(id),
  CHECK ((status = 'waiting') = (decided_at IS NULL)),
  CHECK (status <> 'approved' OR (decided_by IS NOT NULL AND decided_by <> entered_by AND rate_id IS NOT NULL))
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS billing_rate_proposals_one_waiting_idx ON billing_rate_proposals (status) WHERE status = 'waiting';--> statement-breakpoint
-- The order in which rows changed the wallet. Times cannot show it, because a transaction's time is when it began.
CREATE SEQUENCE IF NOT EXISTS billing_ledger_order;--> statement-breakpoint
ALTER TABLE billing_transactions
  ADD COLUMN IF NOT EXISTS ledger_order bigint,
  ADD COLUMN IF NOT EXISTS ledger_return_order bigint;--> statement-breakpoint
CREATE OR REPLACE FUNCTION set_billing_ledger_order() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE takes_at_once boolean := NEW.type::text IN ('wallet_withdraw', 'reversal');
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.ledger_order := NULL; NEW.ledger_return_order := NULL;
    IF NEW.status::text = 'completed' OR (takes_at_once AND NEW.status::text = 'pending') THEN
      NEW.ledger_order := nextval('billing_ledger_order');
    END IF;
    RETURN NEW;
  END IF;
  -- Nobody can choose or change the order.
  NEW.ledger_order := OLD.ledger_order; NEW.ledger_return_order := OLD.ledger_return_order;
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NEW.status::text = 'completed' AND NOT takes_at_once AND OLD.ledger_order IS NULL THEN
      NEW.ledger_order := nextval('billing_ledger_order');
    ELSIF NEW.status::text IN ('failed', 'reversed', 'refunded') AND OLD.ledger_return_order IS NULL
      AND (OLD.status::text = 'completed' OR takes_at_once) THEN
      NEW.ledger_return_order := nextval('billing_ledger_order');
    END IF;
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
DROP TRIGGER IF EXISTS billing_transactions_ledger_order ON billing_transactions;--> statement-breakpoint
CREATE TRIGGER billing_transactions_ledger_order BEFORE INSERT OR UPDATE ON billing_transactions
  FOR EACH ROW EXECUTE FUNCTION set_billing_ledger_order();--> statement-breakpoint
-- A dispute stops the account's withdrawals until staff lift it. A resolved dispute does not lift it by itself.
CREATE TABLE IF NOT EXISTS billing_withdrawal_holds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  dispute_id text NOT NULL UNIQUE,
  reference text NOT NULL,
  dispute_status text NOT NULL,
  resolution text,
  placed_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  lifted_at timestamptz,
  lifted_by uuid REFERENCES users(id),
  lift_reason text,
  CHECK ((lifted_at IS NULL) = (lifted_by IS NULL) AND (lifted_at IS NULL) = (lift_reason IS NULL))
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS billing_withdrawal_holds_open_idx ON billing_withdrawal_holds (user_id) WHERE lifted_at IS NULL;--> statement-breakpoint
-- Unspent money from an international card goes back to that card only.
CREATE TABLE IF NOT EXISTS billing_card_returns (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id),
  deposit_id uuid NOT NULL REFERENCES billing_transactions(id),
  transaction_id uuid NOT NULL UNIQUE REFERENCES billing_transactions(id),
  deposit_reference text NOT NULL,
  amount_usd_cents integer NOT NULL CHECK (amount_usd_cents > 0),
  amount_ngn_kobo integer NOT NULL CHECK (amount_ngn_kobo > 0),
  fee_ngn_kobo integer NOT NULL CHECK (fee_ngn_kobo >= 0),
  status text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'sending', 'completed', 'failed', 'cancelled', 'refused')),
  decided_by uuid REFERENCES users(id),
  decided_at timestamptz,
  refuse_reason text,
  provider_refund_id text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (decided_by IS NULL OR decided_by <> user_id),
  CHECK (status NOT IN ('sending', 'completed', 'refused') OR decided_by IS NOT NULL)
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS billing_card_returns_one_open_idx ON billing_card_returns (deposit_id) WHERE status IN ('waiting', 'sending');--> statement-breakpoint
CREATE INDEX IF NOT EXISTS billing_card_returns_user_idx ON billing_card_returns (user_id);
