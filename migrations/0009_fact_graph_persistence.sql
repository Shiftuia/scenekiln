-- Card 5 (fact_nodes/fact_edges wiring): fact_nodes/fact_edges from 0004 were
-- schema-only (no app code read/wrote them yet), so this redefines their key
-- types rather than migrating data. FactNode/FactEdge ids are minted
-- client-side (CampaignGraphManager.newNodeId/newEdgeId) BEFORE a row exists,
-- so edges within one reduce-step LLM response can reference sibling nodes
-- before any INSERT — a BIGINT IDENTITY PK can't be pre-assigned that way,
-- UUID can (same reasoning as campaigns.id, see 0002).
--
-- session_id/chunk_id become opaque TEXT, not FKs into game_sessions/chunks:
-- FactNode.firstSeenSessionId and FactEdge.sessionId are the session's
-- string slug (e.g. "2026-09-21_223045-ab12"), and FactEdge.chunkId is a
-- display id ("chunk-001"), not either table's bigint PK — a real FK would
-- require resolving both on every fact-extraction write for no behavioural
-- gain over what graph.json already did (store the id verbatim).

DROP TABLE fact_edges;
DROP TABLE fact_nodes;

CREATE TABLE fact_nodes (
  id                    UUID PRIMARY KEY,
  campaign_id           UUID NOT NULL REFERENCES campaigns (id) ON DELETE CASCADE,
  type                  TEXT NOT NULL,
  name                  TEXT NOT NULL,
  aliases               JSONB NOT NULL DEFAULT '[]',
  description           TEXT NOT NULL,
  first_seen_session_id TEXT NOT NULL,
  embedding             vector(1536) NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX fact_nodes_campaign_id_idx ON fact_nodes (campaign_id);
CREATE INDEX fact_nodes_embedding_idx ON fact_nodes USING ivfflat (embedding vector_cosine_ops) WITH (lists = 100);

CREATE TABLE fact_edges (
  id            UUID PRIMARY KEY,
  type          TEXT NOT NULL,
  from_id       UUID NOT NULL REFERENCES fact_nodes (id) ON DELETE CASCADE,
  to_id         UUID NOT NULL REFERENCES fact_nodes (id) ON DELETE CASCADE,
  description   TEXT NOT NULL,
  session_id    TEXT NOT NULL,
  chunk_id      TEXT NULL,
  supersedes    UUID NULL REFERENCES fact_edges (id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX fact_edges_from_id_idx ON fact_edges (from_id);
CREATE INDEX fact_edges_to_id_idx ON fact_edges (to_id);
