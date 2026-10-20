-- OAuth identities (Google/GitHub sign-in). One account can hold several
-- identities across providers plus a magic-link login — see the "one email,
-- one account, only once verified" rule in src/identity/oauth-routes.ts.
-- provider_user_id is the provider's own subject id (Google `sub`, GitHub's
-- numeric `id` as text), not the email — a person can change their Google
-- email without losing the link.

CREATE TABLE oauth_identities (
  provider          TEXT NOT NULL,
  provider_user_id  TEXT NOT NULL,
  account_id        BIGINT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, provider_user_id)
);
CREATE INDEX oauth_identities_account_id_idx ON oauth_identities (account_id);
