-- Soft-delete for game_sessions (card: soft-delete a session, with a 30-day
-- trash). deleted_at gates every read path that lists/serves a session;
-- deleted_by is a free-text label (account email, or 'self-host') since
-- there's no FK-safe identity to point at post account-deletion.
ALTER TABLE game_sessions
  ADD COLUMN deleted_at TIMESTAMPTZ NULL,
  ADD COLUMN deleted_by TEXT NULL;

CREATE INDEX game_sessions_deleted_at_idx ON game_sessions (deleted_at) WHERE deleted_at IS NOT NULL;

-- Graph-edit rollback (CampaignGraphManager.purgeSessionContributions/
-- computeGraphExclusion): the fact's mutable fields immediately before a
-- session's own update, so a session's final purge can revert an edit it
-- made — but only when nothing has touched the fact since. NULL on every
-- pre-existing row (honest: we don't know what came before them, so those
-- are never reverted — see the manager's doc comment).
ALTER TABLE fact_change_events ADD COLUMN before JSONB NULL;

-- purgeSessionContributions() records its own reversal ('restored') as a
-- distinct action so it's auditable apart from the original 'deleted'/
-- 'updated' events it's undoing.
ALTER TABLE fact_change_events DROP CONSTRAINT fact_change_events_action_check;
ALTER TABLE fact_change_events ADD CONSTRAINT fact_change_events_action_check
  CHECK (action IN ('baseline', 'created', 'updated', 'deleted', 'restored'));
