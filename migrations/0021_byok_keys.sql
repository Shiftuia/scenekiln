-- BYOK (bring-your-own-key): per-account OpenRouter API key, obtained via
-- OAuth PKCE (never typed in by hand — see src/byok/oauth-routes.ts) and
-- stored encrypted (AES-256-GCM, src/byok/crypto.ts). The decryption key
-- lives in the BYOK_ENCRYPTION_KEY env var, never in this database — a
-- stolen DB dump/backup alone yields unusable ciphertext.

CREATE TABLE byok_keys (
  account_id    BIGINT PRIMARY KEY REFERENCES accounts (id) ON DELETE CASCADE,
  ciphertext    BYTEA NOT NULL,
  iv            BYTEA NOT NULL,
  auth_tag      BYTEA NOT NULL,
  -- Last 4 characters of the plaintext key, for the "connected as sk-or-...abcd"
  -- UI — never enough to reconstruct or use the key.
  key_last4     TEXT NOT NULL,
  connected_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
