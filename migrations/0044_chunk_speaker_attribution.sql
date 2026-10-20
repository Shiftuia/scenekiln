-- adds chunks.speaker_attribution — the chunk/speaker-attribution
-- stage's output (ADR 0002), persisted independent of chunks.analysis
-- because the stage runs right after transcription, one step ahead of the
-- ANALYZING stage that populates `analysis` — a resumed/retried chunk must
-- not lose an already-computed speaker map (in particular the
-- rollcall-prefix strategy's map, which can only be recomputed from the
-- rollcall's own prefix audio, already discarded by trim time).
ALTER TABLE chunks ADD COLUMN IF NOT EXISTS speaker_attribution JSONB NULL;
