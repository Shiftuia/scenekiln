ALTER TABLE fact_nodes ADD COLUMN confidence TEXT NOT NULL DEFAULT 'high' CHECK (confidence IN ('high', 'medium', 'low'));
ALTER TABLE fact_nodes ADD COLUMN review_status TEXT NOT NULL DEFAULT 'unreviewed' CHECK (review_status IN ('unreviewed', 'confirmed', 'rejected'));
ALTER TABLE fact_edges ADD COLUMN review_status TEXT NOT NULL DEFAULT 'unreviewed' CHECK (review_status IN ('unreviewed', 'confirmed', 'rejected'));
CREATE INDEX fact_nodes_review_idx ON fact_nodes (campaign_id, first_seen_session_id) WHERE confidence IN ('low', 'medium') AND review_status = 'unreviewed' AND deleted_at IS NULL;
CREATE INDEX fact_edges_review_idx ON fact_edges (session_id) WHERE certainty IN ('low', 'medium') AND review_status = 'unreviewed' AND deleted_at IS NULL;
