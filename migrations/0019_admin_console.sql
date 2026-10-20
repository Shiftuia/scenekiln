-- Admin console (the admin console work): impersonation sessions, separate from
-- web_sessions (a normal login) since an impersonation grant is short-lived,
-- always tied back to the admin who started it, and revocable independent
-- of the admin's own login. Only the hash of the token is stored, same
-- pattern as web_sessions/invites.

CREATE TABLE impersonation_sessions (
  token_hash        TEXT PRIMARY KEY,
  admin_account_id  BIGINT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  target_account_id BIGINT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  expires_at        TIMESTAMPTZ NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at          TIMESTAMPTZ NULL
);
CREATE INDEX impersonation_sessions_admin_account_id_idx ON impersonation_sessions (admin_account_id);
