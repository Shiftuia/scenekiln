-- "who's talking" rollcall — a pre-recording exercise where each
-- character's player says one short self-introducing phrase, recorded per
-- (session, character) so the chunk pipeline's speaker-attribution stage
-- can map diarized "Speaker N" labels to characters deterministically
-- instead of guessing from context (see docs/architecture.md's
-- chunk/speaker-attribution section and ADR 0002).
--
-- One row per (session_id, character_id): re-recording a character's sample
-- replaces the previous row's storage_key/duration rather than keeping
-- history — a stale sample is actively wrong (wrong voice/session) and there
-- is no product reason to keep it once superseded, unlike images.images'
-- append-only passport model.
CREATE TABLE rollcall_samples (
  id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  campaign_id       UUID NOT NULL REFERENCES campaigns (id) ON DELETE CASCADE,
  session_id        BIGINT NOT NULL REFERENCES game_sessions (id) ON DELETE CASCADE,
  character_id      TEXT NOT NULL,
  -- Object-store key (same store as chunk audio — see src/storage/object-store.ts).
  storage_key       TEXT NOT NULL,
  mime              TEXT NOT NULL,
  duration_seconds  DOUBLE PRECISION NOT NULL CHECK (duration_seconds >= 0),
  -- Recorded via the rollcall UI's own mic capture; distinguishes a real
  -- take from a future "reuse the same sample" import so a session-2 "use
  -- last rollcall" copy is never confused with a session-2 native take.
  source            TEXT NOT NULL DEFAULT 'recorded' CHECK (source IN ('recorded', 'reused')),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (session_id, character_id)
);
CREATE INDEX rollcall_samples_session_id_idx ON rollcall_samples (session_id);
-- "did campaign X ever complete a rollcall, and when" — powers the
-- "use last rollcall" reuse prompt (§2 of the card: offered on a button,
-- never silently applied) without scanning every session.
CREATE INDEX rollcall_samples_campaign_id_created_at_idx ON rollcall_samples (campaign_id, created_at DESC);
