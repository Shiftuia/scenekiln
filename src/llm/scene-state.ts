import { z } from "zod";
import type { SceneState, ScenePresence, ImageClass, CharacterFramePosition } from "../types.js";

/** Analyst-call output (Call A). Never contains image prose. */
export const ScenePresenceSchema = z.object({
  name: z.string(),
  present: z.boolean().default(true),
  form: z.string().nullish(),
  condition: z.string().nullish(),
  current_action: z.string().nullish(),
});

export const AnalystOutputSchema = z.object({
  summary: z.string(),
  current_scene: z.object({
    location: z.string(),
    description: z.string(),
    // Accepts both the rich object shape and the legacy string[] shape (old
    // sessions / lenient models); normalizeSceneState() unifies them.
    characters_present: z.array(z.union([ScenePresenceSchema, z.string()])).default([]),
    important_visual_elements: z.array(z.string()).default([]),
  }),
  generate_image: z.boolean(),
  // A truncated-response repair (see repairTruncatedJson) may recover
  // everything up through current_scene but lose reason — default it rather
  // than failing the whole chunk over a field that doesn't affect scene state.
  reason: z.string().default(""),
  // Logging-only classification of the requested image. Lenient on purpose:
  // an unexpected label must never fail the chunk, so it is normalised (and
  // dropped when unknown) by normalizeImageClass() rather than enforced here.
  image_class: z.string().nullish(),
  // Short storyteller-register caption for the recap narration, in the
  // session's language — see recap-session-recap-decisions.md §1. Only
  // meaningful alongside generate_image=true, same pattern as image_class.
  recapCaption: z.string().nullish(),
  // Card 4 (session lifecycle) step 5: true if this segment is meaningfully
  // about the game; false for pure table talk/off-topic chunks, which get
  // marked off_topic and excluded from facts/recap. .default(true) is
  // back-compat for analyses persisted before this field existed.
  in_game: z.boolean().default(true),
});
export type AnalystOutput = z.infer<typeof AnalystOutputSchema>;

/**
 * The shape advertised to the provider as the strict JSON schema. Differs
 * from the parsing schema only in characters_present being objects-only
 * (a union of object|string isn't expressible in the strict dialect and
 * the legacy string form is for reading old data, not for new output).
 */
export const AnalystStrictSchema = z.object({
  summary: z.string(),
  current_scene: z.object({
    location: z.string(),
    description: z.string(),
    characters_present: z.array(
      z.object({
        name: z.string(),
        present: z.boolean(),
        form: z.string().nullable(),
        condition: z.string().nullable(),
        current_action: z.string().nullable(),
      }),
    ),
    important_visual_elements: z.array(z.string()),
  }),
  generate_image: z.boolean(),
  reason: z.string(),
  // The strict dialect our converter emits has no enum support; the prompt
  // spells out the three allowed values and normalizeImageClass() validates.
  image_class: z.string().nullable(),
  recapCaption: z.string().nullable(),
  in_game: z.boolean(),
});

export const IMAGE_CLASSES: readonly ImageClass[] = ["establishing", "new_moment", "dramatic_event"];

/** Maps the analyst's free-form image_class to the known set (case/space tolerant); undefined when absent or unrecognised. */
export function normalizeImageClass(value: string | null | undefined): ImageClass | undefined {
  const key = value?.trim().toLowerCase().replace(/[\s-]+/g, "_");
  return (IMAGE_CLASSES as readonly string[]).includes(key ?? "") ? (key as ImageClass) : undefined;
}

/** Prompt-writer output (Call B): structured visual fields for the composer. */
export const VisualDirectionSchema = z.object({
  shot: z.string(),
  environment: z.string(),
  lighting_mood: z.string(),
  characters: z
    .array(
      z.object({
        name: z.string(),
        action: z.string().default(""),
        pose: z.string().nullish(),
        form: z.string().nullish(),
        // Free-form on the wire (see FOCAL_POSITIONS/normalizeFocalPosition) —
        // an unrecognised value is dropped rather than failing the chunk.
        position: z.string().nullish(),
      }),
    )
    .default([]),
  focal_element: z.string().nullish(),
});

export const VisualDirectionStrictSchema = z.object({
  shot: z.string(),
  environment: z.string(),
  lighting_mood: z.string(),
  characters: z.array(
    z.object({
      name: z.string(),
      action: z.string(),
      pose: z.string().nullable(),
      form: z.string().nullable(),
      position: z.string().nullable(),
    }),
  ),
  focal_element: z.string().nullable(),
});

export const FOCAL_POSITIONS: readonly CharacterFramePosition[] = ["left", "right", "center", "background"];

/** Maps the prompt-writer's free-form position label to the known set (case/space tolerant); undefined when absent or unrecognised — compose-prompt.ts then treats the character as background. */
export function normalizeFocalPosition(value: string | null | undefined): CharacterFramePosition | undefined {
  const key = value?.trim().toLowerCase();
  return (FOCAL_POSITIONS as readonly string[]).includes(key ?? "") ? (key as CharacterFramePosition) : undefined;
}

type RawPresence = z.infer<typeof ScenePresenceSchema> | string;

function clean(value: string | null | undefined): string | undefined {
  const t = value?.trim();
  if (!t || /^(null|none|n\/a|humanoid|normal|usual)$/i.test(t)) return undefined;
  return t;
}

export function normalizePresence(entry: RawPresence): ScenePresence {
  if (typeof entry === "string") return { name: entry, present: true };
  const out: ScenePresence = { name: entry.name, present: entry.present ?? true };
  const form = clean(entry.form);
  const condition = clean(entry.condition);
  const action = entry.current_action?.trim();
  if (form) out.form = form;
  if (condition) out.condition = condition;
  if (action && !/^(null|none)$/i.test(action)) out.current_action = action;
  return out;
}

/**
 * Back-compat reader: every consumer of a persisted or freshly parsed scene
 * goes through this so `characters_present` is always ScenePresence[] even
 * when the source is an old session's string[] (or a mix).
 */
export function normalizeSceneState(scene: {
  location: string;
  description: string;
  characters_present?: (RawPresence | ScenePresence)[] | null;
  important_visual_elements?: string[] | null;
}): SceneState {
  return {
    location: scene.location,
    description: scene.description,
    characters_present: (scene.characters_present ?? []).map((e) => normalizePresence(e as RawPresence)),
    important_visual_elements: scene.important_visual_elements ?? [],
  };
}

/** Names of characters currently on screen (present !== false). */
export function presentNames(scene: SceneState | undefined): string[] {
  return (scene?.characters_present ?? []).filter((c) => c.present).map((c) => c.name);
}

/** Human-readable rendering of one presence entry, shared by prompts and the UI. */
export function describePresence(c: ScenePresence): string {
  const bits: string[] = [];
  if (!c.present) bits.push("absent");
  if (c.form) bits.push(`form: ${c.form}`);
  if (c.condition) bits.push(c.condition);
  if (c.current_action) bits.push(c.current_action);
  return bits.length ? `${c.name} (${bits.join("; ")})` : c.name;
}

/**
 * Best-effort JSON extraction from a model response: plain parse, then the
 * outermost {...} (strips fences/stray text), then repairTruncatedJson.
 */
export function extractJsonObject(raw: string, what = "LLM"): unknown {
  const trimmed = raw.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    // Fall back to grabbing the outermost { ... } in case the model added stray text.
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    const candidate = start !== -1 && end !== -1 && end > start ? trimmed.slice(start, end + 1) : trimmed.slice(start === -1 ? 0 : start);
    if (start === -1) {
      throw new Error(`${what} response did not contain a JSON object`);
    }
    try {
      return JSON.parse(candidate);
    } catch {
      // Unescaped quotes inside string values (observed on chunk-002: the
      // model quoted dialogue inside "summary" without escaping) — fix the
      // quoting heuristically before assuming truncation.
      const requoted = repairUnescapedQuotes(candidate);
      if (requoted !== candidate) {
        try {
          return JSON.parse(requoted);
        } catch {
          // fall through to the truncation repair
        }
      }
      // Response may have been truncated mid-object by a token-limit cutoff
      // (e.g. cut off mid-string value, or mid-way through a later key).
      // Attempt to repair a truncated-but-otherwise-well-formed JSON object
      // rather than failing the whole chunk outright.
      const repaired = repairTruncatedJson(trimmed.slice(start));
      if (repaired === undefined) {
        throw new Error(`${what} response did not contain a valid JSON object`);
      }
      return repaired;
    }
  }
}

/**
 * Escapes double quotes that sit *inside* a JSON string value, e.g.
 * `"summary": "He shouted "run!" and fled"`. Heuristic: while inside a
 * string, a `"` only closes it when the next non-whitespace character is a
 * structural one (`,` `:` `}` `]`) or the end of text; any other `"` is
 * treated as unescaped content and gets a backslash. Returns the input
 * unchanged when nothing needed escaping.
 */
export function repairUnescapedQuotes(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (!inString) {
      if (ch === '"') inString = true;
      out += ch;
      continue;
    }
    if (escaped) {
      escaped = false;
      out += ch;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      out += ch;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j++;
      const next = text[j];
      if (next === undefined || next === "," || next === ":" || next === "}" || next === "]") {
        inString = false;
        out += ch;
      } else {
        out += '\\"';
      }
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * Best-effort repair for a JSON object string that was cut off mid-stream
 * (e.g. by a model/provider token limit). The observed truncation shapes
 * from OpenRouter-routed models include being cut off mid-string (inside a
 * value OR a key name), or right after a trailing comma with no following
 * member at all. A naively-closed dangling key (e.g. `..., "reason": "..",
 * "`) is not valid JSON on its own — a bare string can't stand in for a
 * "key": value pair — so simply closing the open quote isn't always enough.
 * Strategy: track comma positions that sit at a JSON member boundary (i.e.
 * outside any string, immediately after a completed value at some nesting
 * depth). Starting from the full text, close any open string, drop any
 * dangling trailing separator, and close all open brackets; if that doesn't
 * parse, backtrack to progressively earlier member-boundary commas and
 * retry. Returns undefined if no boundary yields valid JSON.
 */
export function repairTruncatedJson(text: string): unknown | undefined {
  const boundaryCommaIndexes: number[] = [];
  let inString = false;
  let escaped = false;
  const stack: string[] = [];

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{" || ch === "[") {
      stack.push(ch);
    } else if (ch === "}" || ch === "]") {
      stack.pop();
    } else if (ch === "," && stack.length > 0) {
      boundaryCommaIndexes.push(i);
    }
  }

  const tryClose = (candidate: string): unknown | undefined => {
    // Re-derive open-string/bracket state for this candidate slice.
    let cInString = false;
    let cEscaped = false;
    const cStack: string[] = [];
    for (let i = 0; i < candidate.length; i++) {
      const ch = candidate[i];
      if (cInString) {
        if (cEscaped) cEscaped = false;
        else if (ch === "\\") cEscaped = true;
        else if (ch === '"') cInString = false;
        continue;
      }
      if (ch === '"') cInString = true;
      else if (ch === "{" || ch === "[") cStack.push(ch);
      else if (ch === "}" || ch === "]") cStack.pop();
    }
    let repaired = candidate;
    if (cInString) repaired += '"';
    for (let i = cStack.length - 1; i >= 0; i--) {
      repaired += cStack[i] === "{" ? "}" : "]";
    }
    try {
      return JSON.parse(repaired);
    } catch {
      return undefined;
    }
  };

  // First attempt: the whole truncated text as-is (handles the simple
  // "cut off mid-value" case with nothing dangling after).
  const whole = tryClose(text);
  if (whole !== undefined) return whole;

  // Backtrack to each member-boundary comma, most recent first, dropping
  // whatever incomplete member came after it.
  for (let i = boundaryCommaIndexes.length - 1; i >= 0; i--) {
    const result = tryClose(text.slice(0, boundaryCommaIndexes[i]));
    if (result !== undefined) return result;
  }
  return undefined;
}
