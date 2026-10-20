ALTER TABLE generation_costs ADD COLUMN IF NOT EXISTS provider_cost_micros BIGINT NULL;
ALTER TABLE images ADD COLUMN IF NOT EXISTS cost_micros BIGINT NULL;
ALTER TABLE stage_results ADD COLUMN IF NOT EXISTS cost_micros BIGINT NULL;

UPDATE generation_costs SET provider_cost_micros = round(provider_cost_usd * 1000000)::bigint
  WHERE provider_cost_micros IS NULL AND provider_cost_usd IS NOT NULL;
UPDATE images SET cost_micros = round(cost_usd * 1000000)::bigint
  WHERE cost_micros IS NULL AND cost_usd IS NOT NULL;
UPDATE stage_results SET cost_micros = round(cost_usd::numeric * 1000000)::bigint
  WHERE cost_micros IS NULL AND cost_usd IS NOT NULL;
