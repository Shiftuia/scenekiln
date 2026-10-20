-- fact-extraction-analysis.md §1.3/§3/§5: the fact graph gains two node
-- types (faction, quest), a deterministic PC/NPC role flag, and edge-level
-- when/certainty for recounted-past and suspected facts (a character attacked
-- "previously"; "probably hired by the cult").
-- Additive/nullable only, so an old row (role/when/certainty all NULL) reads
-- back as the old default behaviour ("npc-unset", "now", "stated").
ALTER TABLE fact_nodes ADD COLUMN role TEXT NULL CHECK (role IN ('pc', 'npc'));
ALTER TABLE fact_edges ADD COLUMN "when" TEXT NULL CHECK ("when" IN ('now', 'past'));
ALTER TABLE fact_edges ADD COLUMN certainty TEXT NULL CHECK (certainty IN ('stated', 'suspected'));
