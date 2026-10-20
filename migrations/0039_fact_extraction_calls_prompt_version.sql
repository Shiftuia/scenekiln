-- facts:rebuild replaying saved map responses through today's
-- reducer must not silently apply stale extractor rules (
-- v3 reducer rules never took effect because the rebuild replayed v2
-- extractor output). Stamping the prompt version onto every recorded call
-- lets the rebuild script detect a mismatch and refuse instead of guessing.
ALTER TABLE fact_extraction_calls ADD COLUMN prompt_version TEXT NULL;
