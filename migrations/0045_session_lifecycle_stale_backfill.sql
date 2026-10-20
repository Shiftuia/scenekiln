-- One-time backfill for JOBS_BACKEND=inline deployments never
-- ran session-watchdog-job.ts's cron (registerSessionWatchdog is pg-boss-only;
-- see src/index.ts's new inline sweep), so any session that stopped recording
-- without going through stopSession()'s explicit endSession() call — a dead
-- browser tab, a crashed process — stayed lifecycle='ACTIVE' in Postgres
-- forever, e.g. session id 16 (2026-09-25_213337-ddd5), ACTIVE since 25.09
-- with recording=false and no heartbeat for over a day.
--
-- Standard procedure per the card: idle >= 12h with no active heartbeat gets
-- ENDED with end_reason='auto: idle'. Going forward src/index.ts runs the
-- watchdog every minute even on the inline backend, so this is a one-time
-- catch-up, not a recurring fix.
UPDATE game_sessions
SET lifecycle = 'ENDED', recording = false, paused_at = NULL, ended_at = now(), end_reason = 'auto: idle'
WHERE lifecycle IN ('ACTIVE', 'DISCONNECTED', 'PAUSED')
  AND last_heartbeat_at < now() - interval '12 hours';
