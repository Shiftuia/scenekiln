-- game_sessions/chunks: session metadata and per-chunk records (was
-- session.json / session.json.chunks[]). Heavy fields (audio/transcript/
-- image) store object-storage keys only, never bytes.

CREATE TABLE game_sessions (
  id                        BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  campaign_id               UUID NOT NULL REFERENCES campaigns (id) ON DELETE CASCADE,
  name                      TEXT NULL,
  initial_description       TEXT NULL,
  chunk_duration_seconds    INTEGER NOT NULL,
  current_scene             JSONB NULL,
  last_summary              TEXT NULL,
  previous_image_key        TEXT NULL,
  previous_image_description TEXT NULL,
  fact_extraction_status    TEXT NULL,
  fact_extraction_error     TEXT NULL,
  test_mode                 BOOLEAN NOT NULL DEFAULT false,
  logs                      JSONB NOT NULL DEFAULT '[]',
  created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX game_sessions_campaign_id_idx ON game_sessions (campaign_id);

CREATE TABLE chunks (
  id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  session_id        BIGINT NOT NULL REFERENCES game_sessions (id) ON DELETE CASCADE,
  index             INTEGER NOT NULL,
  audio_key         TEXT NULL,
  transcript_key    TEXT NULL,
  image_key         TEXT NULL,
  status            TEXT NOT NULL,
  error             TEXT NULL,
  analysis          JSONB NULL,
  started_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at      TIMESTAMPTZ NULL,
  UNIQUE (session_id, index)
);
