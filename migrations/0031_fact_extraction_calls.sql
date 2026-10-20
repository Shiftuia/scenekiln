-- step 2: persists every map/reduce LLM call's raw response,
-- tagged with session id + chunk id + step, so (a) a chunk's dropped facts
-- can be diagnosed after the fact (fact-extraction-analysis.md §1/§9 card A
-- — today nothing records what the map step actually returned) and (b) the
-- reduce step can be re-run later against a saved batch of map responses
-- without re-paying for extraction (see facts:rebuild in package.json).
-- Write-only from the app's perspective: nothing here is read back into the
-- graph automatically, only by the rebuild script and by a human debugging.
CREATE TABLE fact_extraction_calls (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  campaign_id   UUID NOT NULL REFERENCES campaigns (id) ON DELETE CASCADE,
  session_id    TEXT NOT NULL,
  step          TEXT NOT NULL CHECK (step IN ('map', 'reduce')),
  -- NULL for the reduce step, which runs once per batch, not per chunk.
  chunk_id      TEXT NULL,
  raw_response  TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX fact_extraction_calls_session_idx ON fact_extraction_calls (campaign_id, session_id, step, created_at);
