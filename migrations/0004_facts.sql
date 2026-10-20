-- fact_nodes/fact_edges: the per-campaign fact graph (was graph.json).
-- pgvector extension + embedding column land here (design doc §3); the
-- column is created now so no later migration is needed once the embedding
-- model/retrieval switch is chosen by a follow-up card — it stays unused
-- until then.

CREATE EXTENSION IF NOT EXISTS "vector";

-- text-embedding-3-small-compatible dimensionality (see design doc §3); the
-- follow-up retrieval card may revisit the model choice, not the column.
CREATE TABLE fact_nodes (
  id                    BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  campaign_id           UUID NOT NULL REFERENCES campaigns (id) ON DELETE CASCADE,
  type                  TEXT NOT NULL,
  name                  TEXT NOT NULL,
  aliases               JSONB NOT NULL DEFAULT '[]',
  description           TEXT NOT NULL,
  first_seen_session_id BIGINT NULL REFERENCES game_sessions (id) ON DELETE SET NULL,
  embedding             vector(1536) NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX fact_nodes_campaign_id_idx ON fact_nodes (campaign_id);
-- ivfflat over hnsw: typical graph size (tens-hundreds of nodes/campaign)
-- doesn't justify hnsw's per-campaign build cost (design doc §3). Requires
-- rows to exist to pick lists sanely, but an empty-table build is valid too.
CREATE INDEX fact_nodes_embedding_idx ON fact_nodes USING ivfflat (embedding vector_cosine_ops) WITH (lists = 100);

-- Append-only: a fact that contradicts an earlier one is a new edge whose
-- supersedes points at the old edge's id, never an in-place overwrite.
CREATE TABLE fact_edges (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  type          TEXT NOT NULL,
  from_id       BIGINT NOT NULL REFERENCES fact_nodes (id) ON DELETE CASCADE,
  to_id         BIGINT NOT NULL REFERENCES fact_nodes (id) ON DELETE CASCADE,
  description   TEXT NOT NULL,
  session_id    BIGINT NOT NULL REFERENCES game_sessions (id) ON DELETE CASCADE,
  chunk_id      BIGINT NULL REFERENCES chunks (id) ON DELETE SET NULL,
  supersedes    BIGINT NULL REFERENCES fact_edges (id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX fact_edges_from_id_idx ON fact_edges (from_id);
CREATE INDEX fact_edges_to_id_idx ON fact_edges (to_id);
