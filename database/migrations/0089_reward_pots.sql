-- PLAN-0234 phase 2: automatic refills for the reward pots, money set aside for each claim, and a pause for each pot.
-- New tables and one wider check only. No existing row or balance is changed.
CREATE TABLE IF NOT EXISTS reward_pots (
  pot text PRIMARY KEY CHECK (pot IN ('promotional_ad_reserve', 'rewards_fund_available', 'cfig_conversion_reserve', 'platform_operating_reserve')),
  -- Refills fill the pots in this order.
  fill_order integer NOT NULL UNIQUE,
  target_cents bigint NOT NULL CHECK (target_cents >= 0),
  refills_paused boolean NOT NULL,
  -- The most that new claims may cost. Empty means only the money in the pot limits them.
  daily_limit_cents bigint CHECK (daily_limit_cents >= 0),
  monthly_limit_cents bigint CHECK (monthly_limit_cents >= 0),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);--> statement-breakpoint
INSERT INTO reward_pots (pot, fill_order, target_cents, refills_paused) VALUES
  ('promotional_ad_reserve', 1, 5000, false),
  ('rewards_fund_available', 2, 20000, true),
  ('cfig_conversion_reserve', 3, 2000, true),
  ('platform_operating_reserve', 4, 10000, false)
ON CONFLICT (pot) DO NOTHING;--> statement-breakpoint
-- One row. Publisher payments cleared before started_at are never counted.
CREATE TABLE IF NOT EXISTS reward_refill_state (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  share_percent integer NOT NULL DEFAULT 25 CHECK (share_percent BETWEEN 0 AND 100),
  all_paused boolean NOT NULL DEFAULT false,
  carry_microusd bigint NOT NULL DEFAULT 0 CHECK (carry_microusd >= 0 AND carry_microusd < 10000),
  -- Refills from spend that was refunded later. Taken from the next refills.
  owed_microusd bigint NOT NULL DEFAULT 0 CHECK (owed_microusd >= 0),
  started_at timestamptz NOT NULL DEFAULT clock_timestamp()
);--> statement-breakpoint
INSERT INTO reward_refill_state (id) VALUES (true) ON CONFLICT (id) DO NOTHING;--> statement-breakpoint
-- Each cleared payment is counted once, and taken back at most once.
CREATE TABLE IF NOT EXISTS reward_refill_items (
  settlement_item_id uuid NOT NULL REFERENCES ads_promoter_settlement_items(id) ON DELETE RESTRICT,
  kind text NOT NULL CHECK (kind IN ('refill', 'take_back')),
  advertiser_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  crimfig_share_cents integer NOT NULL CHECK (crimfig_share_cents >= 0),
  -- The part of the ad spend paid with reward money. It refills nothing.
  reward_money_cents integer NOT NULL DEFAULT 0 CHECK (reward_money_cents >= 0),
  amount_microusd bigint NOT NULL CHECK (amount_microusd >= 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (settlement_item_id, kind)
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS reward_refill_items_advertiser_idx ON reward_refill_items (advertiser_id);--> statement-breakpoint
-- Money the system moved by itself. What administrators move stays in platform_reserve_transfers.
CREATE TABLE IF NOT EXISTS reward_pot_movements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('refill', 'take_back', 'claim_top_up')),
  from_pot text REFERENCES reward_pots(pot),
  to_pot text REFERENCES reward_pots(pot),
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  claim_request_id uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (from_pot IS NOT NULL OR to_pot IS NOT NULL)
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS reward_pot_movements_created_idx ON reward_pot_movements (created_at);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS reward_refill_pauses (
  request_id uuid PRIMARY KEY,
  pot text REFERENCES reward_pots(pot),
  paused boolean NOT NULL,
  reason text NOT NULL,
  actor_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);--> statement-breakpoint
COMMENT ON COLUMN reward_refill_pauses.pot IS 'NULL means all pots.';--> statement-breakpoint
-- People who asked to claim before the money was there, in the order they asked.
CREATE TABLE IF NOT EXISTS reward_claim_waits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  advertiser_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  milestone_id text NOT NULL,
  cost_cents integer NOT NULL CHECK (cost_cents > 0),
  state text NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'claimed', 'lapsed')),
  asked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ready_at timestamptz
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS reward_claim_waits_open_uq ON reward_claim_waits (advertiser_id, milestone_id) WHERE state = 'waiting';--> statement-breakpoint
CREATE INDEX IF NOT EXISTS reward_claim_waits_order_idx ON reward_claim_waits (asked_at, id) WHERE state = 'waiting';--> statement-breakpoint
DROP TRIGGER IF EXISTS reward_refill_items_immutable ON reward_refill_items;--> statement-breakpoint
CREATE TRIGGER reward_refill_items_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON reward_refill_items FOR EACH STATEMENT EXECUTE FUNCTION protect_rewards_audit_ledger();--> statement-breakpoint
DROP TRIGGER IF EXISTS reward_pot_movements_immutable ON reward_pot_movements;--> statement-breakpoint
CREATE TRIGGER reward_pot_movements_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON reward_pot_movements FOR EACH STATEMENT EXECUTE FUNCTION protect_rewards_audit_ledger();--> statement-breakpoint
DROP TRIGGER IF EXISTS reward_refill_pauses_immutable ON reward_refill_pauses;--> statement-breakpoint
CREATE TRIGGER reward_refill_pauses_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON reward_refill_pauses FOR EACH STATEMENT EXECUTE FUNCTION protect_rewards_audit_ledger();--> statement-breakpoint
ALTER TABLE admin_action_confirmations DROP CONSTRAINT IF EXISTS admin_action_confirmations_kind_check;--> statement-breakpoint
ALTER TABLE admin_action_confirmations ADD CONSTRAINT admin_action_confirmations_kind_check CHECK (
  kind IN ('reserve_transfer', 'seed_commitment', 'operating_proceeds', 'switch_on', 'rate_set', 'rate_approve', 'reward_change_ask', 'reward_change_approve', 'reward_refills'));
