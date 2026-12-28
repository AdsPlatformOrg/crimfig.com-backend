-- PLAN-0182: 'hybrid' now means the owner turned AdStation on. Existing hybrid slots have only ever
-- delivered Network ads, so keep that behavior until their owner chooses otherwise.
UPDATE adstation_slots SET slot_type = 'network' WHERE slot_type = 'hybrid';
