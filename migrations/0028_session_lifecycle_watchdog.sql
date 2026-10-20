-- Expand the lifecycle state machine without invalidating card 2's ACTIVE rows.
ALTER TABLE game_sessions
  DROP CONSTRAINT IF EXISTS game_sessions_lifecycle_check;

ALTER TABLE game_sessions
  ADD CONSTRAINT game_sessions_lifecycle_check
    CHECK (lifecycle IN ('ACTIVE', 'DISCONNECTED', 'PAUSED', 'ENDED')),
  ADD COLUMN IF NOT EXISTS recording_started_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS disconnected_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS recorded_seconds INTEGER NOT NULL DEFAULT 0;

DROP INDEX IF EXISTS game_sessions_one_live_per_campaign;
CREATE UNIQUE INDEX game_sessions_one_live_per_campaign
  ON game_sessions (campaign_id) WHERE lifecycle <> 'ENDED';

CREATE INDEX IF NOT EXISTS game_sessions_watchdog_idx
  ON game_sessions (lifecycle, last_heartbeat_at)
  WHERE lifecycle <> 'ENDED';
