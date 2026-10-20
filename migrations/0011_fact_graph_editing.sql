-- Card 5 (fact graph editing API): lets a human create/edit/delete nodes and
-- edges directly, not just the LLM extraction pipeline. Soft-delete
-- (deleted_at) instead of DELETE so a removed fact can never silently
-- reappear via a stale in-flight extraction merge, and so cascade-deleted
-- edges keep their row for audit. `origin` distinguishes model-authored
-- facts from human ones for the UI's provenance badge; `version` backs
-- optimistic-concurrency checks on PATCH.
ALTER TABLE fact_nodes ADD COLUMN origin TEXT NOT NULL DEFAULT 'model' CHECK (origin IN ('model', 'human_added', 'human_edited'));
ALTER TABLE fact_nodes ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE fact_nodes ADD COLUMN deleted_at TIMESTAMPTZ NULL;
CREATE INDEX fact_nodes_active_campaign_id_idx ON fact_nodes (campaign_id) WHERE deleted_at IS NULL;

ALTER TABLE fact_edges ADD COLUMN origin TEXT NOT NULL DEFAULT 'model' CHECK (origin IN ('model', 'human_added', 'human_edited'));
ALTER TABLE fact_edges ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE fact_edges ADD COLUMN deleted_at TIMESTAMPTZ NULL;
CREATE INDEX fact_edges_active_from_id_idx ON fact_edges (from_id) WHERE deleted_at IS NULL;
CREATE INDEX fact_edges_active_to_id_idx ON fact_edges (to_id) WHERE deleted_at IS NULL;
