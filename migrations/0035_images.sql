-- images: provenance passport for every picture the app ever writes to
-- storage — scene renders, character reference crops/uploads, recap
-- source stills. One row per file (never overwritten); `deleted_at` is a
-- soft marker only, mirroring the trash convention used elsewhere (see
-- migration 0033's doc comment) — nothing here ever hard-deletes a row on
-- its own. `chunks.image_id` (added below) points at the row for that
-- chunk's own scene image; a character's *active* reference version is
-- tracked separately (characters.data.activeReferenceImageId — see the
-- reference-library card) since one character can have many `images` rows
-- but only one is "the" current reference.
CREATE TABLE images (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id         UUID NOT NULL REFERENCES campaigns (id) ON DELETE CASCADE,
  kind                TEXT NOT NULL CHECK (kind IN ('scene', 'character_reference', 'recap', 'other')),
  session_id          BIGINT NULL REFERENCES game_sessions (id) ON DELETE SET NULL,
  chunk_index         INTEGER NULL,
  character_id        TEXT NULL,
  storage_key         TEXT NOT NULL,
  width               INTEGER NULL,
  height              INTEGER NULL,
  mime                TEXT NOT NULL,
  source              TEXT NOT NULL CHECK (source IN ('generated', 'uploaded', 'crop', 'stylized')),
  model               TEXT NULL,
  provider            TEXT NULL,
  style_preset_id     TEXT NULL,
  -- sha256 of the resolved style block actually injected into the prompt
  -- (preset fragment or custom text) — lets two images be recognised as
  -- "same style" without storing the whole block redundantly per row.
  style_fragment_hash TEXT NULL,
  prompt              TEXT NULL,
  -- Human-readable slot labels ("Aria", "group-photo") for the reference
  -- images this generation was given — not images.id FKs: character crops
  -- aren't reliably recorded as their own `images` rows yet (see the
  -- reference-library card), so this stays descriptive-only for now.
  reference_image_labels TEXT[] NULL,
  seed                BIGINT NULL,
  -- Effective campaign.allowBlood at generation time (see chunk-processor's
  -- Image prompt log line) — recorded here per the operator's fundamental-passport
  -- requirement even though it has no dedicated slot in the original field
  -- list; null for non-generated rows (uploads/crops have no sanitize pass).
  allow_blood         BOOLEAN NULL,
  cost_usd            NUMERIC NULL,
  generation_cost_id  BIGINT NULL REFERENCES generation_costs (id) ON DELETE SET NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at          TIMESTAMPTZ NULL
);
CREATE INDEX images_campaign_id_created_at_idx ON images (campaign_id, created_at);
CREATE INDEX images_session_id_chunk_index_idx ON images (session_id, chunk_index);
CREATE INDEX images_character_id_idx ON images (character_id) WHERE character_id IS NOT NULL;

-- Additive: the chunk's own scene image, alongside the existing image_key
-- (untouched — see the images-passport card's migration note).
ALTER TABLE chunks ADD COLUMN image_id UUID NULL REFERENCES images (id) ON DELETE SET NULL;
