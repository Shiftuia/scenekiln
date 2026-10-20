-- fact-graph node quality — a museum-item/event with zero
-- relations in this session (a spell cast, a status effect, a passing
-- flash of light with no lasting object) is noise that clutters the graph
-- and the Journey view. Rather than dropping such a node outright (the
-- extractor may still be right that it's worth a description), flag it so
-- the UI can hide it by default. Boolean, not an overload of the existing
-- pc/npc `role` column, since incidental applies to any node type while
-- role's CHECK/semantics are character-only (see types.ts doc comment).
ALTER TABLE fact_nodes ADD COLUMN incidental BOOLEAN NOT NULL DEFAULT false;
