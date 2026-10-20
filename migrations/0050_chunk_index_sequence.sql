-- ADR 0001 card 8 chaos e2e caught a real multipod bug: chunk index was a
-- pod-local in-process counter (RecordingController.nextChunkIndex), so two
-- web pods serving the same session could independently assign the same
-- index to two different uploads — the second pod's INSERT then hit the
-- (session_id, index) unique constraint as a raw, unhandled 500 instead of
-- being prevented. Move index allocation into Postgres: one atomic
-- UPDATE ... RETURNING per upload serializes it across every pod the same
-- way a single process's counter did.
ALTER TABLE game_sessions ADD COLUMN next_chunk_index INTEGER NOT NULL DEFAULT 0;

-- Backfill so continuing/rehydrating an existing session can't allocate an
-- index already used by one of its own chunks.
UPDATE game_sessions s SET next_chunk_index = coalesce(
  (SELECT max(c.index) + 1 FROM chunks c WHERE c.session_id = s.id), 0
);
