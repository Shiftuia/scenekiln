-- step 1: fact_nodes.role (migration 0025) has been set by
-- reduceSessionFacts on every node created since af74aa8, but nodes created
-- before that commit (any campaign extracted before the role column
-- existed) still read role=NULL — a campaign imported before role tracking is one of
-- them (19 nodes, 9 characters, all role=NULL). Backfill using the exact
-- same rule the code uses at reduce time (matchesRoster in
-- src/facts/extraction.ts): case-insensitive, Cyrillic yo/ye folded, against that
-- node's own campaign's characters.data->>'name'. Additive/idempotent —
-- only touches character nodes that are still NULL.
UPDATE fact_nodes fn
SET role = 'pc'
WHERE fn.type = 'character'
  AND fn.role IS NULL
  AND fn.deleted_at IS NULL
  AND EXISTS (
    SELECT 1 FROM characters c
    WHERE c.campaign_id = fn.campaign_id
      AND lower(translate(c.data->>'name', 'ё', 'е')) = ANY (
        SELECT lower(translate(x, 'ё', 'е'))
        FROM jsonb_array_elements_text(fn.aliases || to_jsonb(ARRAY[fn.name])) AS x
      )
  );

UPDATE fact_nodes
SET role = 'npc'
WHERE type = 'character' AND role IS NULL AND deleted_at IS NULL;
