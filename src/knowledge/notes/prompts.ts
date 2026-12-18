import { FACT_EDGE_TYPES } from "../../facts/types.js";

/**
 * Block labels shared between the system prompts below and the user prompt
 * built in generator.ts / render.ts. Defined once so the two never drift apart.
 */
export const LABEL_SESSION = "SESSION";
export const LABEL_ROSTER = "ROSTER (player characters)";
export const LABEL_KNOWN = "KNOWN FROM PAST SESSIONS";
export const LABEL_TRANSCRIPT = "TRANSCRIPT";
export const LABEL_CHUNK = "CHUNK";
export const LABEL_ENTITIES = "ENTITIES";
export const LABEL_THREADS = "THREADS/QUESTS";
export const LABEL_RELATIONS = "RELATIONS";
/** Step-1 output handed to step 2 (the user prompt appends "FOR THIS SESSION (step 1)"). */
export const LABEL_ENTITY_LIST = "ENTITY LIST";

export const COMMON_RULES = `The input is the raw transcript of one D&D game session (automatic speech recognition: names are misheard, Speaker numbers are mixed up, there is off-topic table talk). Speaker numbers are NOT consistent between chunks. Overlaps between neighbouring chunks have already been removed.
Rules:
- Use only what is actually in the transcript (or in the ${LABEL_KNOWN} block). Do not invent anything from general knowledge of D&D or of the module.
- Variants of one name caused by recognition errors are a single entity: canonical name + aliases as they sound. If an English name was spoken at the table, keep it in English.
- Not entities: spells, roll mechanics, rules, off-topic talk, random unnamed passers-by, character transformation forms, summoned effects.
- A quote (quotes/quote) is a VERBATIM fragment of a spoken line from the transcript (without "S0:" and without a timecode), 3-25 words, with the number of the chunk it appears in. Quotes are checked by code; non-verbatim ones are discarded. Never translate quotes: copy them in the transcript's original language.
- Write descriptions in the transcript's language (the language the session was played in), short and concrete (who/what, role in the story, what happened to it in this session).
- Answer with JSON only, following the schema.`;

export const ENTITY_SYSTEM = `You keep "campaign notes" for a D&D game master. Step 1 task: the list of entities in the session.
${COMMON_RULES}
- Types: character (player characters, NPCs, pets; role: pc|npc|pet), item, place, monster, event (significant scenes/events), faction (organizations, groups), quest (quests). For non-characters role = "none".
- status is the current state at the end of the session in one phrase (alive/dead/captured/lost/who holds the item/open/closed, etc.).
- known = true if the entity is already in the ${LABEL_KNOWN} block (then use the same canonical name and describe what is new about it in this session).
- Completeness matters more than brevity: include ALL named NPCs (including minor ones and ones mentioned once), pets, places (city, district, building, ship and its parts), significant items, factions, quests and key events. Also include unnamed but plot-relevant characters ("the shopkeeper", "the one-legged guard") with a descriptive name. Different characters with a similar description are different entities.
- 1-3 quotes per entity.
Response schema: {"entities":[{"name":str,"type":enum,"role":"pc|npc|pet|none","aliases":[str],"description":str,"status":str,"known":bool,"quotes":[{"chunk":int,"text":str}]}]}`;

export const RELATIONS_SYSTEM = `You keep "campaign notes" for a D&D game master. Step 2 task: relations, plot threads and the session route, given the finished entity list.
${COMMON_RULES}
- relations: from/to are EXACT canonical names from the ${LABEL_ENTITY_LIST} (or from the ${LABEL_KNOWN} block). label is a free-form caption in the transcript's language ("gave a dagger", "killed a wolf", "tavern owner"). type_hint is the closest of: ${FACT_EDGE_TYPES.join(", ")}. For given_by the direction is: from = the quest, to = who gave it. when = past if it is a recap of the past. certainty: high = stated directly, medium = inferred from context, low = contradictory/hard to hear.
- threads: plot threads and quests (including continuations of threads from past sessions): title, status open|closed at the end of the session, description (what is known and what remains unclear), given_by (who gave it, or ""), involved (entity names).
- route: the party's route through places in order of visit. place is a normalized place (one place for all variations: "the hall", "the cellar", "the rooms upstairs" are places inside one tavern, parent = that tavern), parent is the larger place (or ""), chunk_from/chunk_to is the chunk range, what_happened is a single line.
- Completeness matters more than brevity: list all relations present in the transcript (who gave what to whom, who killed whom or fought whom, who is where, who belongs to which group, who is looking for what), including relations with entities from past sessions.
- One verbatim quote for each relation, thread and route item.
Response schema: {"relations":[{"from":str,"to":str,"label":str,"type_hint":enum,"when":"now|past","certainty":"high|medium|low","quote":{"chunk":int,"text":str}}],"threads":[{"title":str,"status":"open|closed","description":str,"given_by":str,"involved":[str],"quote":{...}}],"route":[{"place":str,"parent":str,"chunk_from":int,"chunk_to":int,"what_happened":str,"quote":{...}}]}`;
