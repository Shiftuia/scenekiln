ALTER TABLE core_entities ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'none';

UPDATE core_entities
SET role = kind
WHERE kind IN ('pc', 'npc', 'pet') AND role = 'none' AND NOT ('role' = ANY(locked_fields));

WITH ranked AS (
  SELECT ces.core_entity_id, nr.body->>'type' AS entity_type,
         row_number() OVER (
           PARTITION BY ces.core_entity_id
           ORDER BY count(*) DESC, max(nr.session_id) DESC, nr.body->>'type'
         ) AS rank
  FROM core_entity_sources ces
  JOIN note_records nr ON nr.id = ces.note_record_id AND nr.kind = 'entity'
  WHERE nr.body->>'type' IN ('character', 'item', 'place', 'monster', 'event', 'faction', 'quest')
  GROUP BY ces.core_entity_id, nr.body->>'type'
)
UPDATE core_entities ce
SET kind = ranked.entity_type
FROM ranked
WHERE ce.id = ranked.core_entity_id AND ranked.rank = 1
  AND NOT ('kind' = ANY(ce.locked_fields));

UPDATE core_entities
SET kind = 'unknown'
WHERE kind NOT IN ('character', 'item', 'place', 'monster', 'event', 'faction', 'quest')
  AND NOT ('kind' = ANY(locked_fields));
