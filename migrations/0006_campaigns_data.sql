-- campaigns/characters gain a `data JSONB` column carrying the full
-- Campaign/CampaignCharacter shape (style prompt, visual state, photo
-- paths, etc — see src/types.ts) verbatim, alongside the already-normalized
-- id/name/legacy_slug/owner columns used for querying and FKs. Storing the
-- whole record as JSONB (rather than a column per field) matches how much
-- of this shape already changes per feature (photoLocation, referenceMode,
-- visual* fields) without a migration each time — see design doc §1 intro:
-- "метаданные и структурированные поля (JSONB)" is explicitly the pattern
-- chosen for chunks.analysis; campaigns/characters follow the same rule.

ALTER TABLE campaigns ADD COLUMN data JSONB NOT NULL DEFAULT '{}';

-- Upsert key for the migration script's idempotent re-run: one row per
-- (campaign, character-id-inside-data). A plain UNIQUE(campaign_id) would
-- collapse a campaign's whole roster into one row; this keys on the
-- character's own id (already a UUID from campaign.json) nested in JSONB.
CREATE UNIQUE INDEX characters_campaign_data_id_idx ON characters (campaign_id, (data ->> 'id'));

-- Same idempotency need for campaigns themselves: legacy_slug is the stable
-- natural key across migration re-runs (the UUID id is only assigned once,
-- on first insert, then looked up by legacy_slug on every subsequent run —
-- see scripts/migrate-json-to-postgres.ts). Self-host has at most one
-- campaign per legacy_slug; NULL legacy_slug (hosted-created campaigns,
-- once that exists) never collides since NULL <> NULL.
CREATE UNIQUE INDEX campaigns_legacy_slug_idx ON campaigns (legacy_slug) WHERE legacy_slug IS NOT NULL;

-- current-campaign.json's single pointer (self-host has no per-user
-- selection) becomes one row per account instead of a file.
CREATE TABLE current_campaign_selection (
  account_id    BIGINT PRIMARY KEY REFERENCES accounts (id) ON DELETE CASCADE,
  campaign_id   UUID NOT NULL REFERENCES campaigns (id) ON DELETE CASCADE,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
