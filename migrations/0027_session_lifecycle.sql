-- ADR 0001 §4.1 (arch card 2): active-recording state — status, heartbeat,
-- pause — moves from RecordingController/SessionManager's in-memory fields
-- into game_sessions, so a process restart or a second replica serving the
-- same campaign sees the same state instead of a fresh in-memory default.
ALTER TABLE game_sessions
  ADD COLUMN lifecycle         TEXT NOT NULL DEFAULT 'ENDED' CHECK (lifecycle IN ('ACTIVE', 'ENDED')),
  ADD COLUMN recording         BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN paused_at         TIMESTAMPTZ NULL,
  ADD COLUMN last_heartbeat_at TIMESTAMPTZ NULL,
  ADD COLUMN ended_at          TIMESTAMPTZ NULL,
  ADD COLUMN end_reason        TEXT NULL;

-- "One active recording per campaign" as a DB invariant instead of only
-- RecordingController.busy in one process's memory — startNew()/
-- continueExisting() rely on this unique-violation (23505) to turn a
-- would-be second concurrent session into a 409, across processes too.
CREATE UNIQUE INDEX game_sessions_one_live_per_campaign
  ON game_sessions (campaign_id) WHERE lifecycle = 'ACTIVE';
