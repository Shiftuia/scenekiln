-- Immutable provenance for all new fact mutations. Existing rows receive an
-- honest baseline: their original change event predates this journal.
CREATE TABLE fact_change_events (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  campaign_id UUID NOT NULL REFERENCES campaigns (id) ON DELETE CASCADE,
  fact_kind   TEXT NOT NULL CHECK (fact_kind IN ('node', 'edge')),
  fact_id     UUID NOT NULL,
  action      TEXT NOT NULL CHECK (action IN ('baseline', 'created', 'updated', 'deleted')),
  actor       TEXT NOT NULL CHECK (actor IN ('model', 'human', 'unknown')),
  session_id  TEXT NULL,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX fact_change_events_fact_idx ON fact_change_events (fact_kind, fact_id, occurred_at DESC);
CREATE INDEX fact_change_events_campaign_session_idx ON fact_change_events (campaign_id, session_id) WHERE session_id IS NOT NULL;

INSERT INTO fact_change_events (campaign_id, fact_kind, fact_id, action, actor, session_id, occurred_at)
SELECT campaign_id, 'node', id, 'baseline', 'unknown', NULLIF(first_seen_session_id, 'manual'), updated_at
FROM fact_nodes;

INSERT INTO fact_change_events (campaign_id, fact_kind, fact_id, action, actor, session_id, occurred_at)
SELECT fn.campaign_id, 'edge', fe.id, 'baseline', 'unknown', NULLIF(fe.session_id, 'manual'), fe.created_at
FROM fact_edges fe
JOIN fact_nodes fn ON fn.id = fe.from_id;
