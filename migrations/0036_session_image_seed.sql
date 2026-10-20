-- Per-session stable image seed (the project's decision, 2026-09-26): generated
-- once at session start, reused for every scene image in that session so a
-- capability-supporting model (seedream-5-0-lite, flux.2-*) renders a
-- consistent look across the session instead of a fresh random seed per
-- call. Reference-image generation is unaffected — it seeds per-generation
-- (see the reference-library card), never from this column.
ALTER TABLE game_sessions ADD COLUMN image_seed BIGINT NULL;
