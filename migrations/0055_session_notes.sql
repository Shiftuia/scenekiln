-- 0055_session_notes.sql
-- Knowledge v2 layer 1: session notes (ADR 0003, K2)
-- Immutable per-session notes extracted from whole de-overlapped transcripts in 2 calls.

CREATE TABLE IF NOT EXISTS session_notes (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id           UUID NOT NULL REFERENCES campaigns (id) ON DELETE CASCADE,
  session_id            BIGINT NOT NULL REFERENCES game_sessions (id) ON DELETE CASCADE,
  model                 TEXT NOT NULL,
  prompt_version        TEXT NOT NULL,
  status                TEXT NOT NULL, -- pending | running | done | failed | skipped_insufficient_balance
  raw_json              JSONB NULL,
  metrics               JSONB NULL,
  cost_micros           BIGINT NOT NULL DEFAULT 0,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (session_id)
);

CREATE INDEX IF NOT EXISTS session_notes_campaign_session_idx ON session_notes (campaign_id, session_id);

CREATE TABLE IF NOT EXISTS note_records (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id           UUID NOT NULL REFERENCES campaigns (id) ON DELETE CASCADE,
  session_id            BIGINT NOT NULL REFERENCES game_sessions (id) ON DELETE CASCADE,
  notes_id              UUID NOT NULL REFERENCES session_notes (id) ON DELETE CASCADE,
  kind                  TEXT NOT NULL, -- entity | relation | thread | place
  key                   TEXT NOT NULL, -- normalised name / pair of names
  body                  JSONB NOT NULL DEFAULT '{}'::jsonb,
  text                  TEXT NOT NULL DEFAULT '', -- flattened for search
  quotes                JSONB NOT NULL DEFAULT '[]'::jsonb, -- [{chunk, text}]
  unsupported           BOOLEAN NOT NULL DEFAULT false,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS note_records_campaign_session_idx ON note_records (campaign_id, session_id);
CREATE INDEX IF NOT EXISTS note_records_campaign_kind_idx ON note_records (campaign_id, kind);
