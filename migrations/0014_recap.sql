-- Recap (storyteller narration + Ken Burns slideshow): session's spoken
-- language, cached recap generation state (RecapRecord, see src/types.ts),
-- and the per-chunk caption the recap narration is built from. Recap audio
-- itself is an ObjectStore blob (key under sessions/<id>/recap/), never a
-- DB column — only its metadata lives here, same pattern as image_key.
ALTER TABLE game_sessions ADD COLUMN language TEXT NULL;
ALTER TABLE game_sessions ADD COLUMN recap JSONB NULL;

ALTER TABLE chunks ADD COLUMN recap_caption TEXT NULL;
ALTER TABLE chunks ADD COLUMN recap_caption_language TEXT NULL;
ALTER TABLE chunks ADD COLUMN recap_caption_generated_at TIMESTAMPTZ NULL;
