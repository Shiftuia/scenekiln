ALTER TABLE generation_costs
  ADD COLUMN account_id BIGINT NULL REFERENCES accounts (id) ON DELETE SET NULL;

UPDATE generation_costs gc
SET account_id = c.owner_account_id
FROM campaigns c
WHERE gc.campaign_id = c.id
  AND gc.account_id IS NULL;

CREATE OR REPLACE FUNCTION generation_costs_set_account_id()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.account_id IS NULL AND NEW.campaign_id IS NOT NULL THEN
    SELECT owner_account_id INTO NEW.account_id FROM campaigns WHERE id = NEW.campaign_id;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER generation_costs_set_account_id_before_insert
  BEFORE INSERT ON generation_costs
  FOR EACH ROW EXECUTE FUNCTION generation_costs_set_account_id();

CREATE INDEX generation_costs_account_id_created_at_idx ON generation_costs (account_id, created_at);
