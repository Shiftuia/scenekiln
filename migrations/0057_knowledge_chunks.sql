-- 0057_knowledge_chunks.sql
-- Knowledge v2 layer 3: retrieval index (ADR 0003, K4)
-- Hybrid search over atomic note records and transcript passages.

DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS vector;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'pgvector extension not available; falling back to FTS only: %', SQLERRM;
END $$;

DO $$
DECLARE
  has_vector BOOLEAN := false;
BEGIN
  SELECT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'vector') INTO has_vector;

  IF has_vector THEN
    EXECUTE '
      CREATE TABLE IF NOT EXISTS knowledge_chunks (
        id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        campaign_id       UUID NOT NULL REFERENCES campaigns (id) ON DELETE CASCADE,
        session_id        BIGINT NOT NULL REFERENCES game_sessions (id) ON DELETE CASCADE,
        source            TEXT NOT NULL, -- ''note_record'' | ''transcript''
        source_id         TEXT NOT NULL,
        chunk_index       INTEGER NULL,
        text              TEXT NOT NULL,
        tsv               tsvector GENERATED ALWAYS AS (to_tsvector(''simple'', text)) STORED,
        embedding         vector(1024) NULL,
        embedding_model   TEXT NULL,
        created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
      )';

    EXECUTE '
      CREATE INDEX IF NOT EXISTS knowledge_chunks_embedding_hnsw_idx
        ON knowledge_chunks USING hnsw (embedding vector_cosine_ops)';
  ELSE
    EXECUTE '
      CREATE TABLE IF NOT EXISTS knowledge_chunks (
        id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        campaign_id       UUID NOT NULL REFERENCES campaigns (id) ON DELETE CASCADE,
        session_id        BIGINT NOT NULL REFERENCES game_sessions (id) ON DELETE CASCADE,
        source            TEXT NOT NULL, -- ''note_record'' | ''transcript''
        source_id         TEXT NOT NULL,
        chunk_index       INTEGER NULL,
        text              TEXT NOT NULL,
        tsv               tsvector GENERATED ALWAYS AS (to_tsvector(''simple'', text)) STORED,
        embedding         TEXT NULL,
        embedding_model   TEXT NULL,
        created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
      )';
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS knowledge_chunks_tsv_gin_idx
  ON knowledge_chunks USING gin (tsv);

CREATE INDEX IF NOT EXISTS knowledge_chunks_campaign_session_idx
  ON knowledge_chunks (campaign_id, session_id);
