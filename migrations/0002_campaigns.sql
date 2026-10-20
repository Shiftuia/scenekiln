-- campaigns, characters, memberships, invites/magic_links.
-- campaigns.id is a UUID surrogate PK (not the old string slug), by design:
-- see design doc §1 changelog for the 2026-09-21 reversal. legacy_slug carries the
-- old id (e.g. "001-campaign") for migration traceability only; it is never
-- a key and never appears in object-storage paths.

CREATE EXTENSION IF NOT EXISTS "pgcrypto"; -- gen_random_uuid()

CREATE TABLE campaigns (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name              TEXT NOT NULL,
  legacy_slug       TEXT NULL,
  owner_account_id  BIGINT NOT NULL REFERENCES accounts (id) ON DELETE RESTRICT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE characters (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  campaign_id   UUID NOT NULL REFERENCES campaigns (id) ON DELETE CASCADE,
  data          JSONB NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX characters_campaign_id_idx ON characters (campaign_id);

CREATE TABLE memberships (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  campaign_id   UUID NOT NULL REFERENCES campaigns (id) ON DELETE CASCADE,
  account_id    BIGINT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  role          TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (campaign_id, account_id)
);

-- Shared mechanism for login and campaign invites: both are magic links,
-- invites additionally scope to campaign_id + role.
CREATE TABLE invites (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  token_hash    TEXT NOT NULL,
  email         TEXT NOT NULL,
  purpose       TEXT NOT NULL CHECK (purpose IN ('login', 'invite')),
  campaign_id   UUID NULL REFERENCES campaigns (id) ON DELETE CASCADE,
  role          TEXT NULL,
  account_id    BIGINT NULL REFERENCES accounts (id) ON DELETE SET NULL,
  expires_at    TIMESTAMPTZ NOT NULL,
  consumed_at   TIMESTAMPTZ NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (token_hash)
);
