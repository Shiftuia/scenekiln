-- game_sessions keeps its existing string session id ("2026-09-21_223045-ab12",
-- produced by newSessionId() in session-manager.ts) as the public identifier
-- used in every URL/API param/object-store key path -- it does NOT get
-- UUID-rekeyed like campaigns did (see data-layer design doc §1 decision
-- log). `slug` carries that string; the bigint `id` stays purely an
-- internal FK target for the chunks table.
ALTER TABLE game_sessions ADD COLUMN slug TEXT NOT NULL DEFAULT '';
ALTER TABLE game_sessions ALTER COLUMN slug DROP DEFAULT;
CREATE UNIQUE INDEX game_sessions_campaign_slug_idx ON game_sessions (campaign_id, slug);

-- ChunkRecord.skipReason / .composedImagePrompt had no column yet (see
-- src/types.ts) -- the silent/short-chunk guard's reason and the exact
-- prompt sent to the image model, both needed by the session inspector.
ALTER TABLE chunks ADD COLUMN skip_reason TEXT NULL;
ALTER TABLE chunks ADD COLUMN composed_image_prompt TEXT NULL;
