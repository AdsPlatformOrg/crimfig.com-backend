-- PLAN-0183: a direct deal can run in several chosen slots. slot_id keeps its meaning (null is every AdStation slot),
-- and always holds one of the chosen slots, so code from before this release never shows a deal outside them.
-- Existing deals need no rows here and keep the slots they have.
CREATE TABLE IF NOT EXISTS adstation_direct_campaign_slots (
  direct_campaign_id uuid NOT NULL REFERENCES adstation_direct_campaigns(id) ON DELETE CASCADE,
  slot_id uuid NOT NULL REFERENCES adstation_slots(id) ON DELETE CASCADE,
  PRIMARY KEY (direct_campaign_id, slot_id)
);
CREATE INDEX IF NOT EXISTS adstation_direct_campaign_slots_slot_id_idx ON adstation_direct_campaign_slots (slot_id);

-- Deleting a slot used to clear slot_id, which would spread its deals to every slot. Refuse the deletion instead.
-- Deleting the whole website still removes its slots and deals together.
ALTER TABLE adstation_direct_campaigns DROP CONSTRAINT IF EXISTS adstation_direct_campaigns_slot_id_fkey;
ALTER TABLE adstation_direct_campaigns ADD CONSTRAINT adstation_direct_campaigns_slot_id_fkey
  FOREIGN KEY (slot_id) REFERENCES adstation_slots(id);
