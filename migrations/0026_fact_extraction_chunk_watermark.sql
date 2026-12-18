-- fact-extraction-analysis.md / campaign-language-facts.md §4: "after Continue → Stop
-- of the same session, does extraction run over all chunks again?" — yes, extractSessionFacts
-- queried every DONE chunk with no memory of what a previous run already fed into
-- extraction, so re-stopping after a Continue duplicated every fact. This column
-- records the highest chunk index a fact-extraction run has already consumed for
-- this session; NULL means "never run" (all existing sessions, and any session
-- whose extraction never completed) so the next run still sees every chunk.
ALTER TABLE game_sessions ADD COLUMN fact_extraction_last_chunk_index INTEGER NULL;
