-- pipeline-stage framework (ADR 0002). One row per stage
-- execution attempt, keyed for exact-input replay (facts:rebuild / a future
-- `pipeline:rerun`): (scope, pipeline, stage, stage_version, input_hash).
-- Additive only — no existing table changes, no behaviour change.
CREATE TABLE stage_results (
  id            BIGSERIAL PRIMARY KEY,
  campaign_id   TEXT NOT NULL,
  session_id    BIGINT NULL,
  chunk_index   INTEGER NULL,
  pipeline      TEXT NOT NULL,
  stage         TEXT NOT NULL,
  stage_version TEXT NOT NULL,
  input_hash    TEXT NOT NULL,
  output        JSONB NULL,
  model         TEXT NULL,
  cost_usd      DOUBLE PRECISION NULL,
  duration_ms   INTEGER NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('ok', 'error')),
  error         TEXT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Lookup for the runner's "replay by saved result" path: latest successful
-- row for one exact (scope, stage, version, input).
CREATE INDEX stage_results_lookup_idx
  ON stage_results (campaign_id, pipeline, stage, stage_version, input_hash, created_at DESC)
  WHERE status = 'ok';

-- Session/chunk browsing (inspector, `pipeline:rerun --from-saved`).
CREATE INDEX stage_results_session_idx ON stage_results (campaign_id, session_id, chunk_index);
