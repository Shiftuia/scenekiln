-- 0056_campaign_core.sql
-- Knowledge v2 layer 2: campaign core (ADR 0003, K3)
-- Incrementally merged entity cards and open threads for the campaign.

CREATE TABLE IF NOT EXISTS core_entities (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id           UUID NOT NULL REFERENCES campaigns (id) ON DELETE CASCADE,
  kind                  TEXT NOT NULL, -- pc | npc | faction | location | item | ...
  canonical_name        TEXT NOT NULL,
  aliases               TEXT[] NOT NULL DEFAULT '{}',
  summary               TEXT NOT NULL DEFAULT '',
  current_status        TEXT NOT NULL DEFAULT '',
  first_session_id      BIGINT NULL REFERENCES game_sessions (id) ON DELETE SET NULL,
  last_session_id       BIGINT NULL REFERENCES game_sessions (id) ON DELETE SET NULL,
  sessions_count        INT NOT NULL DEFAULT 1,
  mention_count         INT NOT NULL DEFAULT 1,
  pinned                BOOLEAN NOT NULL DEFAULT false,
  locked_fields         TEXT[] NOT NULL DEFAULT '{}',
  merged_into_id        UUID NULL REFERENCES core_entities (id) ON DELETE SET NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS core_entities_campaign_idx ON core_entities (campaign_id);
CREATE INDEX IF NOT EXISTS core_entities_canonical_name_idx ON core_entities (campaign_id, canonical_name);
CREATE INDEX IF NOT EXISTS core_entities_merged_idx ON core_entities (merged_into_id);

CREATE TABLE IF NOT EXISTS core_entity_sources (
  core_entity_id        UUID NOT NULL REFERENCES core_entities (id) ON DELETE CASCADE,
  note_record_id        UUID NOT NULL REFERENCES note_records (id) ON DELETE CASCADE,
  PRIMARY KEY (core_entity_id, note_record_id)
);

CREATE INDEX IF NOT EXISTS core_entity_sources_entity_idx ON core_entity_sources (core_entity_id);
CREATE INDEX IF NOT EXISTS core_entity_sources_record_idx ON core_entity_sources (note_record_id);

CREATE TABLE IF NOT EXISTS core_threads (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id           UUID NOT NULL REFERENCES campaigns (id) ON DELETE CASCADE,
  kind                  TEXT NOT NULL, -- quest | promise | debt | mystery | threat
  title                 TEXT NOT NULL,
  summary               TEXT NOT NULL DEFAULT '',
  status                TEXT NOT NULL DEFAULT 'open', -- open | progressed | closed
  opened_session_id     BIGINT NULL REFERENCES game_sessions (id) ON DELETE SET NULL,
  last_session_id       BIGINT NULL REFERENCES game_sessions (id) ON DELETE SET NULL,
  closed_session_id     BIGINT NULL REFERENCES game_sessions (id) ON DELETE SET NULL,
  pinned                BOOLEAN NOT NULL DEFAULT false,
  locked_fields         TEXT[] NOT NULL DEFAULT '{}',
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS core_threads_campaign_idx ON core_threads (campaign_id);

CREATE TABLE IF NOT EXISTS core_thread_sources (
  core_thread_id        UUID NOT NULL REFERENCES core_threads (id) ON DELETE CASCADE,
  note_record_id        UUID NOT NULL REFERENCES note_records (id) ON DELETE CASCADE,
  PRIMARY KEY (core_thread_id, note_record_id)
);

CREATE INDEX IF NOT EXISTS core_thread_sources_thread_idx ON core_thread_sources (core_thread_id);
CREATE INDEX IF NOT EXISTS core_thread_sources_record_idx ON core_thread_sources (note_record_id);
