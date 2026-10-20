import { z } from "zod";
import { zodToStrictJsonSchema } from "../../llm/json-schema.js";
import { parseStructuredOutput } from "../../llm/structured-repair.js";
import { renderPreviousChunkTailBlock } from "../../llm/scene-analysis.js";
import type { PromptFile } from "../../llm/prompts.js";
import type { Stage } from "../core/stage.js";

const confidence = z.enum(["high", "medium", "low"]);
const NEW_ENTITY_TYPES = ["character", "item", "place", "monster", "event", "faction", "quest"] as const;
// v3: the old events.max(10) cap silently dropped
// participants once a chunk had more than 10 concrete events — "who was
// present" lost the competition against "what happened" for the same 10
// slots. `present` is now a separate, uncapped roster of who was in the
// scene, so attendance never has to compete with event-slot budget.
// `present` is optional so old stage_results rows (pre-v3, no such field)
// still parse — StoryLogSchema.parse() on an old saved row yields
// present: undefined, read as "no data" everywhere downstream.
export const StoryLogSchema = z.object({
  speakers: z.array(z.object({ speaker: z.string(), character: z.string().nullable(), confidence })),
  events: z.array(z.object({
    who: z.array(z.string()), action: z.string(), target: z.string().nullish(), where: z.string().nullish(),
    kind: z.enum(["moved", "met", "fought", "gave", "got", "agreed", "learned", "present", "other"]),
    confidence,
    evidence: z.object({ quote: z.string(), timecode: z.string().nullable() }).nullable().optional(),
  })).max(30),
  new_entities: z.array(z.object({ name: z.string(), type: z.enum(NEW_ENTITY_TYPES), note: z.string() })),
  meta_ignored: z.boolean(),
  present: z.array(z.string()).optional(),
  /**
   * Visibility of the lenient-coercion rescue (§3): how
   * many fields (and which) this chunk's story had to default because the
   * raw response was schema-invalid or cut off by the token cap. Not sent
   * to the model — attached to the parsed output by makeStoryStage below so
   * stage_results and the chunk-detail UI can both show it. Absent/0 for a
   * clean response (the overwhelmingly common case).
   */
  defaultedFieldCount: z.number().optional(),
  defaultedFields: z.array(z.string()).optional(),
  truncated: z.boolean().optional(),
});
export type StoryLog = z.infer<typeof StoryLogSchema>;

// Strict provider schemas require every property; optional event fields use null on the wire.
const strictSchema = z.object({
  speakers: z.array(z.object({ speaker: z.string(), character: z.string().nullable(), confidence: z.string() })),
  events: z.array(z.object({ who: z.array(z.string()), action: z.string(), target: z.string().nullable(), where: z.string().nullable(), kind: z.string(), confidence: z.string(), evidence: z.object({ quote: z.string(), timecode: z.string().nullable() }).nullable() })),
  new_entities: z.array(z.object({ name: z.string(), type: z.string(), note: z.string() })),
  meta_ignored: z.boolean(),
  present: z.array(z.string()),
});

export interface StoryInput {
  transcript: string;
  roster: { name: string; description: string; playerName?: string }[];
  location: string;
  previous?: StoryLog;
  language: string;
  model: string;
  openRouterUser?: string;
  /** ChunkContext (ADR 0002): same-session predecessor chunk's raw transcript tail, context only — never a source of events/entities to extract. Absent = disabled, or no predecessor. */
  previousTranscriptTail?: string;
}

/** Coerces an out-of-vocabulary new_entities.type (models sometimes free-write "NPC", "city", etc.) to the closed FactNode-type vocabulary before schema validation, folding the original label into the note instead of crashing the whole chunk's story — same convention as facts/types.ts's normalizeFactEdgeType. */
function normalizeNewEntityTypes(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || !Array.isArray((raw as { new_entities?: unknown }).new_entities)) return raw;
  const entities = (raw as { new_entities: { type?: unknown; note?: unknown }[] }).new_entities;
  return {
    ...raw,
    new_entities: entities.map((e) => {
      if (typeof e.type === "string" && (NEW_ENTITY_TYPES as readonly string[]).includes(e.type)) return e;
      const original = typeof e.type === "string" ? e.type : String(e.type);
      const note = typeof e.note === "string" ? e.note : "";
      return { ...e, type: "event", note: note ? `[${original}] ${note}` : `[${original}]` };
    }),
  };
}

const PreprocessedStoryLogSchema = z.preprocess(normalizeNewEntityTypes, StoryLogSchema);

const EVENT_KINDS = ["moved", "met", "fought", "gave", "got", "agreed", "learned", "present", "other"] as const;

/**
 * Upper bound on the story stage's completion tokens (§1).
 * Measured from real story responses in stage output (chunks.analysis->story,
 * sessions 10.09/25.09/01.10, 78 chunks, 2-11 events observed — the schema
 * allows up to 30): JSON size scales roughly linearly with event count, worst
 * observed ratio ~627 chars/event (chunk-020, 01.10, 11 events, 3002 chars
 * total). At the schema's 30-event ceiling that extrapolates to ~18,800
 * chars for events alone; +~600 chars of headroom for speakers/new_entities/
 * present overhead (observed up to ~900 chars on top of events at low event
 * counts) gives ~19,400 chars. At a conservative 2.5 chars/token for mixed
 * Cyrillic dialogue + JSON structure (Cyrillic text tokenizes denser than
 * ASCII), that's ~7,760 tokens — rounded up to 8000 for margin. The old
 * 1800 was sized for the pre-v3 cap of 10 events and never revisited when
 * raised it to 30 + added `present`, which is exactly why
 * chunk-001/005/007/008 on 01.10 got cut off mid-stream (
 * finding) even though none of them were anywhere near today's measured
 * worst case — the model was already writing toward a budget that could
 * never fit 30 events' worth of JSON.
 */
export const STORY_MAX_TOKENS = 8000;

/**
 * Fills in defensible defaults for an invalid/missing events[] entry rather
 * than dropping the whole chunk's story over one bad event (§3):
 * an unrecognised `kind` folds to "other" (never a guess at which real kind
 * it meant), missing `who`/`action` default to "nobody in particular"/"" so
 * the event still counts toward `present` without inventing specifics, and
 * evidence/target/where default to null (optional on the wire already).
 */
function lenientEvent(e: unknown): unknown {
  const obj = (e && typeof e === "object" ? e : {}) as Record<string, unknown>;
  return {
    who: Array.isArray(obj.who) ? obj.who : [],
    action: typeof obj.action === "string" ? obj.action : "",
    target: typeof obj.target === "string" ? obj.target : null,
    where: typeof obj.where === "string" ? obj.where : null,
    kind: typeof obj.kind === "string" && (EVENT_KINDS as readonly string[]).includes(obj.kind) ? obj.kind : "other",
    confidence: typeof obj.confidence === "string" && ["high", "medium", "low"].includes(obj.confidence) ? obj.confidence : "low",
    evidence: null,
  };
}

/**
 * Fills in defensible defaults for a missing/invalid speaker entry — same
 * rationale as lenientEvent, needed because a response truncated mid-stream
 * (observed chunk-008, 01.10: cut off right after `"confidence":`) can leave
 * speakers[0].confidence Required even though the array itself parsed fine.
 * An unrecognised confidence folds to "low" (a guess, never invented as
 * certain), a missing/non-string speaker label defaults to "unknown speaker"
 * rather than dropping the entry (dropping would silently lose a line of
 * dialogue's whole attribution).
 */
function lenientSpeaker(s: unknown): unknown {
  const obj = (s && typeof s === "object" ? s : {}) as Record<string, unknown>;
  return {
    speaker: typeof obj.speaker === "string" ? obj.speaker : "unknown speaker",
    character: typeof obj.character === "string" ? obj.character : null,
    confidence: typeof obj.confidence === "string" && ["high", "medium", "low"].includes(obj.confidence) ? obj.confidence : "low",
  };
}

function lenientStoryLog(candidate: unknown): unknown {
  const normalized = normalizeNewEntityTypes(candidate);
  const c = (normalized && typeof normalized === "object" ? normalized : {}) as Record<string, unknown>;
  return {
    speakers: (Array.isArray(c.speakers) ? c.speakers : []).map(lenientSpeaker),
    events: (Array.isArray(c.events) ? c.events : []).map(lenientEvent).slice(0, 30),
    new_entities: Array.isArray(c.new_entities) ? c.new_entities : [],
    meta_ignored: typeof c.meta_ignored === "boolean" ? c.meta_ignored : true,
    present: Array.isArray(c.present) ? c.present : [],
  };
}

export function makeStoryStage(prompt: PromptFile): Stage<StoryInput, StoryLog> {
  return {
    pipeline: "chunk", id: "story", version: prompt.version,
    async run(input, ctx) {
      let usage: { model: string; costUsd: number | null; finishReason?: string } | undefined;
      const request = {
        system: prompt.text,
        user: `LANGUAGE: ${input.language}\nLOCATION: ${input.location}\nROSTER: ${JSON.stringify(input.roster)}\nPREVIOUS CHUNK STORY: ${JSON.stringify(input.previous ?? null)}${renderPreviousChunkTailBlock(input.previousTranscriptTail)}\nTRANSCRIPT:\n${input.transcript}`,
        model: input.model,
        openRouterUser: input.openRouterUser,
        jsonMode: true,
        jsonSchema: { name: "chunk_story", schema: zodToStrictJsonSchema(strictSchema) },
        temperature: 0.1,
        reasoningEffort: "minimal" as const,
        maxTokens: STORY_MAX_TOKENS,
        onUsage: (info: { model: string; costUsd: number | null; finishReason?: string }) => { usage = info; },
      };
      const raw = await ctx.llm.complete(request);
      const { value: parsed, defaultedFieldCount, defaultedFields, truncated } = await parseStructuredOutput({
        raw,
        schemaName: "Chunk story",
        schema: PreprocessedStoryLogSchema,
        lenientCoerce: lenientStoryLog,
        finishReason: usage?.finishReason,
      });
      for (const event of parsed.events) {
        if (event.evidence && !input.transcript.includes(event.evidence.quote)) event.evidence = null;
      }
      // A "low" confidence speaker->character match is a guess, not a fact —
      // null it out here so every downstream consumer (fact-extraction's
      // SPEAKERS context, future graph/recap readers) sees "unknown" rather
      // than a specific name it would otherwise treat as evidenced
      // (§2: "someone from the party", never invented).
      for (const speaker of parsed.speakers) {
        if (speaker.confidence === "low") speaker.character = null;
      }
      // Visibility of the lenient-coercion rescue (§3) —
      // rides on the stage's own output (saved to stage_results verbatim)
      // rather than a side channel, so the chunk-detail UI and
      // stage_results both read it from one place. Omitted when nothing was
      // defaulted, matching StoryLogSchema's optional fields.
      if (defaultedFieldCount > 0) {
        parsed.defaultedFieldCount = defaultedFieldCount;
        parsed.defaultedFields = defaultedFields;
        parsed.truncated = truncated;
      }
      return { output: parsed, model: usage?.model ?? input.model, costUsd: usage?.costUsd ?? null };
    },
  };
}
