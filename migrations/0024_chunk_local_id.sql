-- Browser upload idempotency must survive process restarts. Existing chunks
-- remain valid without a client id, while retries dedupe within one session.
ALTER TABLE chunks ADD COLUMN local_id TEXT NULL;
CREATE UNIQUE INDEX chunks_session_local_id_unique ON chunks (session_id, local_id);
