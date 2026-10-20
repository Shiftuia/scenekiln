-- Card 4 (session lifecycle) step 5: mark (never delete) chunks the analyst
-- judged in_game=false, so fact extraction and recap chunk-selection can
-- exclude them while transcript/audio/status remain untouched.
ALTER TABLE chunks
  ADD COLUMN IF NOT EXISTS off_topic BOOLEAN NOT NULL DEFAULT false;
