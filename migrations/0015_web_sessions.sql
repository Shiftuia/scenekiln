-- Hosted-mode login sessions (the hosted-mode login-sessions work). Separate from `invites`, which
-- carries the magic-link token itself (purpose='login') — this table is the
-- resulting logged-in session once that token is consumed. Only the hash of
-- the session token is stored, same pattern as invites.token_hash.

CREATE TABLE web_sessions (
  token_hash  TEXT PRIMARY KEY,
  account_id  BIGINT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  expires_at  TIMESTAMPTZ NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX web_sessions_account_id_idx ON web_sessions (account_id);
