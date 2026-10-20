-- "Previously on…" carryover between sessions of the same campaign.
-- `carryover` is the deterministic recap this session leaves
-- behind once it ends (current_scene + last few chunks' summaries — see
-- src/session/carryover.ts); `carryover_context` is what THIS session
-- received from its predecessor at creation time (pre-filled, editable in
-- the New Session dialog before the first chunk is ever analysed).
ALTER TABLE game_sessions
  ADD COLUMN carryover TEXT NULL,
  ADD COLUMN carryover_context TEXT NULL;
