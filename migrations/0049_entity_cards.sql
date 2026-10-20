-- Entity cards pipeline: a second, independent
-- read of the same session data as the fact graph — one card per entity (character/
-- place/item/faction/event/monster/quest), not a node/edge graph. Runs as its own job
-- with its own feature flag (settings.entityCardsEnabled) so it can be disabled without
-- touching the graph pipeline, and vice versa (gate decision: neither depends on the
-- other; a shared input, the chunk story stage, is fine).
CREATE TABLE entity_cards (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id UUID NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  name TEXT NOT NULL,
  aliases JSONB NOT NULL DEFAULT '[]',
  description TEXT NOT NULL DEFAULT '',
  -- One line per other card this one is linked to: [{ "cardId": "...", "label": "..." }].
  -- Denormalized (not a join table) since cards are read as a flat list/detail view, never
  -- traversed like the graph — a mini-graph of up to 15 neighbors per card (per the product
  -- spec) is cheap to keep inline and avoids a second persistence shape to maintain.
  links JSONB NOT NULL DEFAULT '[]',
  -- Up to a handful of transcript quotations backing this card: [{ "text", "sessionId", "chunkId", "timecode" }].
  quotes JSONB NOT NULL DEFAULT '[]',
  first_seen_session_id TEXT NOT NULL,
  last_seen_session_id TEXT NOT NULL,
  confidence TEXT NOT NULL DEFAULT 'high',
  -- Mirrors fact_nodes.review_status (unreviewed/confirmed/rejected) so the Cards tab can reuse
  -- the same "confirm/reject a low-confidence item" UX as the graph's Facts review panel — see
  -- "переиспользовать review низкой уверенности". A rejected card is soft-hidden
  -- (deleted_at), never re-asserted by a later merge() for the same (campaign, name, type).
  review_status TEXT NOT NULL DEFAULT 'unreviewed',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at TIMESTAMPTZ NULL
);

CREATE INDEX idx_entity_cards_campaign ON entity_cards (campaign_id) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX idx_entity_cards_campaign_name_type ON entity_cards (campaign_id, lower(name), type) WHERE deleted_at IS NULL;

-- Own watermark/status columns (not shared with fact_extraction_*) so the two pipelines'
-- progress/toggling never interact — "карточки не должны зависеть от графа".
ALTER TABLE game_sessions ADD COLUMN card_extraction_last_chunk_index INTEGER NULL;
ALTER TABLE game_sessions ADD COLUMN card_extraction_status TEXT NULL;
ALTER TABLE game_sessions ADD COLUMN card_extraction_error TEXT NULL;
