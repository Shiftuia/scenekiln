-- generation_costs: real per-call spend as billed by the provider
-- (OpenRouter's usage.cost, returned in the response body — see
-- src/costs/cost-recorder.ts), not a hardcoded price-list estimate. The
-- estimate this replaces silently drifted from IMAGE_MODEL's actual price
-- for a while with no way to notice; this table lets the operator reconcile against
-- OpenRouter's own billing.
CREATE TABLE generation_costs (
  id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  campaign_id       UUID NULL REFERENCES campaigns (id) ON DELETE SET NULL,
  session_id        BIGINT NULL REFERENCES game_sessions (id) ON DELETE SET NULL,
  chunk_index       INTEGER NULL,
  call_type         TEXT NOT NULL,
  model             TEXT NOT NULL,
  -- NULL = provider did not report a cost for this call ("we don't know");
  -- 0 = provider confirmed it was free. Never conflate the two.
  provider_cost_usd NUMERIC NULL,
  succeeded         BOOLEAN NOT NULL,
  usage             JSONB NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX generation_costs_created_at_idx ON generation_costs (created_at);
CREATE INDEX generation_costs_session_id_idx ON generation_costs (session_id);
CREATE INDEX generation_costs_call_type_idx ON generation_costs (call_type);
