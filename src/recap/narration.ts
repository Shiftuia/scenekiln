import type { LLMProvider } from "../llm/provider.js";
import { zodToStrictJsonSchema } from "../llm/json-schema.js";
import { extractJsonObject } from "../llm/scene-state.js";
import { loadPromptFile, type PromptFile } from "../llm/prompts.js";
import { RecapNarrationOutputSchema, RecapNarrationStrictSchema } from "./schema.js";
import { segmentCharBudget } from "./timing.js";
import type { ChunkRecord, RecapSegment } from "../types.js";

const NARRATION_JSON_SCHEMA = { name: "recap_narration", schema: zodToStrictJsonSchema(RecapNarrationStrictSchema) };

let cachedPrompt: PromptFile | undefined;

/** Loaded once per process, same convention as llm/prompts.ts getPrompts(). */
export function getNarratorPrompt(): PromptFile {
  if (!cachedPrompt) cachedPrompt = loadPromptFile("recap-narrator");
  return cachedPrompt;
}

/** One per chunk that actually produced an image, in chronological (chunkOrder) order — the unit the narration pass turns into segments. */
export interface CaptionBeat {
  chunkId: string;
  imagePath: string;
  /** Absent when the chunk predates this feature, or its analyst call failed to produce one — the narrator writes a bridging line instead (decision doc §1). */
  caption?: string;
}

/** Extracts the ordered caption beats a session's narration is built from — every DONE chunk with an image, whether or not it has a caption (decision doc: "never skip a picture the players saw"). */
export function buildCaptionBeats(chunks: ChunkRecord[]): CaptionBeat[] {
  return chunks
    .filter((c) => c.imagePath)
    .map((c) => ({ chunkId: c.id, imagePath: c.imagePath!, ...(c.recapCaption ? { caption: c.recapCaption } : {}) }));
}

export function buildNarratorUserPrompt(beats: CaptionBeat[], language: string, perSegmentCharBudget: number, maxScriptChars: number): string {
  const lines = beats.map((b, i) => `${i + 1}. [id=${b.chunkId}] ${b.caption ?? "(no caption recorded for this image — bridge it from the beats around it)"}`);
  return `SESSION LANGUAGE: ${language} (write every segment's text in this language).

PER-IMAGE LENGTH: aim for roughly ${perSegmentCharBudget} characters per segment — each image stays on screen only as long as its own line takes to narrate.

TARGET TOTAL LENGTH: keep the combined text of all segments under ${maxScriptChars} characters — trim detail rather than dropping a beat.

BEATS IN CHRONOLOGICAL ORDER (${beats.length} image(s)):
${lines.join("\n")}

Write the narration and respond with the JSON object described in your instructions.`;
}

/**
 * Runs the end-of-session narration pass: turns the ordered caption beats
 * into one segment per beat (same order, same chunkId, never merged or
 * dropped — see prompts/recap-narrator.md). Segments carry no timing yet;
 * that is filled in once TTS synthesis produces audio (see the recap audio
 * task). Card 1: each segment is additionally capped to perSegmentCharBudget
 * (secondsPerImage × the language's measured chars/second — see timing.ts)
 * so no single image outruns its own on-screen time; capScriptLength then
 * still enforces the overall maxScriptChars ceiling by trimming
 * proportionally, never by dropping a chunkId.
 */
export async function runNarrationPass(
  llm: LLMProvider,
  beats: CaptionBeat[],
  language: string,
  maxScriptChars: number,
  model?: string,
  secondsPerImage = 7,
): Promise<RecapSegment[]> {
  if (!beats.length) return [];

  const perSegmentCharBudget = segmentCharBudget(secondsPerImage, language);
  const prompt = getNarratorPrompt();
  const raw = await llm.complete({
    system: prompt.text,
    user: buildNarratorUserPrompt(beats, language, perSegmentCharBudget, maxScriptChars),
    jsonMode: true,
    jsonSchema: NARRATION_JSON_SCHEMA,
    model,
    temperature: 0.5,
    reasoningEffort: "minimal",
    // ~170 chars/beat anchor (decision doc §0); generous ceiling for a long session.
    maxTokens: 3000,
  });
  const parsed = RecapNarrationOutputSchema.parse(extractJsonObject(raw, "Recap narration"));

  // The model is instructed to return exactly one segment per beat, in
  // order — but never trust that blindly: re-key by chunkId and fall back
  // to the beat's own caption (or an empty bridging string) for anything
  // missing, so a model slip can never silently drop an image from the recap.
  const byChunkId = new Map(parsed.segments.map((s) => [s.chunkId, s.text]));
  const segments: RecapSegment[] = beats.map((b) => ({
    chunkId: b.chunkId,
    text: capSegmentText(byChunkId.get(b.chunkId) ?? b.caption ?? "", perSegmentCharBudget),
    imagePath: b.imagePath,
  }));

  return capScriptLength(segments, maxScriptChars);
}

/** Assembles the segments' text into the full narration script, in order. */
export function renderScript(segments: RecapSegment[]): string {
  return segments.map((s) => s.text).filter((t) => t.trim()).join(" ");
}

/** Trims text to fit charBudget on a word boundary, matching capScriptLength's trimming style. No-op under budget. */
function capSegmentText(text: string, charBudget: number): string {
  if (text.length <= charBudget) return text;
  const trimmed = text.slice(0, charBudget);
  const lastSpace = trimmed.lastIndexOf(" ");
  return (lastSpace > 0 ? trimmed.slice(0, lastSpace) : trimmed).trim();
}

/**
 * Enforces RECAP_MAX_SCRIPT_CHARS by trimming each segment's text
 * proportionally down to fit, never by removing a segment — every image
 * keeps its chunkId and a (possibly shorter) line, per the decision doc's
 * "merge, do not truncate — a recap that stops mid-session is worse than a
 * compressed one" (interpreted here as "compress every beat a little", not
 * "cut the story off at the cap and lose the last beats").
 */
export function capScriptLength(segments: RecapSegment[], maxScriptChars: number): RecapSegment[] {
  const nonEmptyCount = segments.filter((s) => s.text.trim()).length;
  const maxNonEmpty = Math.floor((maxScriptChars + 1) / 2);
  if (nonEmptyCount > maxNonEmpty) {
    const nonEmptyPositions = segments.flatMap((segment, index) => segment.text.trim() ? [index] : []);
    const kept = new Set(Array.from({ length: maxNonEmpty }, (_, i) => nonEmptyPositions[maxNonEmpty === 1 ? 0 : Math.round(i * (nonEmptyPositions.length - 1) / (maxNonEmpty - 1))]));
    // The cap cannot fit even one character per beat. Retain every mapping,
    // keep beats across the session (including the ending), and leave the
    // rest textless rather than overflowing the configured maximum.
    return capScriptLength(segments.map((segment, index) => kept.has(index) ? segment : { ...segment, text: "" }), maxScriptChars);
  }
  const separatorCount = Math.max(0, nonEmptyCount - 1);
  const textTotal = segments.reduce((n, s) => n + s.text.length, 0);
  if (textTotal + separatorCount <= maxScriptChars || textTotal === 0) return segments;
  const textBudget = Math.max(1, maxScriptChars - separatorCount);
  const ratio = textBudget / textTotal;
  return segments.map((s) => {
    const targetLen = Math.max(1, Math.floor(s.text.length * ratio));
    if (s.text.length <= targetLen) return s;
    // Trim on a word boundary rather than mid-word.
    const trimmed = s.text.slice(0, targetLen);
    const lastSpace = trimmed.lastIndexOf(" ");
    return { ...s, text: (lastSpace > 0 ? trimmed.slice(0, lastSpace) : trimmed).trim() };
  });
}
