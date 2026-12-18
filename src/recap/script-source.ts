import type { LLMProvider } from "../llm/provider.js";
import { buildCaptionBeats, renderScript, runNarrationPass } from "./narration.js";
import type { RecapSegment } from "../types.js";

export interface NarrationScriptChunkInput {
  chunkId: string;
  /** Storyteller-register caption from ChunkRecord.recapCaption; absent when the analyst call failed or predates the feature. */
  caption?: string;
  imagePath?: string;
}

export interface NarrationScriptInput {
  /** Chronological order — chunkOrder, not chunk.index (retries can leave gaps). */
  chunks: NarrationScriptChunkInput[];
  language: string;
  maxScriptChars: number;
  /** Card 1: target seconds each image stays on screen — bounds each segment's text so no image outruns its own slide time. Defaults to 7s (the middle of the 5–10s range) when omitted. */
  secondsPerImage?: number;
}

export interface NarrationScript {
  /** Full narration text, in order — this is what's sent to TTS. */
  script: string;
  /** One entry per imaged chunk (or bridging entry for uncaptioned images — see StubNarrationScriptSource). No timing yet; the recap generator fills startMs/durationMs after synthesis. */
  segments: Omit<RecapSegment, "startMs" | "durationMs">[];
}

/**
 * Builds (or returns an already-stored) narration script + per-image
 * segment breakdown for a session. The real implementation — an LLM pass
 * that rewrites captions into a coherent storyteller arc — is task
 * the real narration-builder work's responsibility (decision doc §1). This interface is the
 * integration seam: RecapGenerator depends only on this, so swapping the
 * stub below for the real narration builder (once merged) is a one-line
 * change in index.ts, no changes to the audio/timing/API code.
 */
export interface NarrationScriptSource {
  build(input: NarrationScriptInput): Promise<NarrationScript>;
}

export class LlmNarrationScriptSource implements NarrationScriptSource {
  constructor(private readonly llm: LLMProvider, private readonly model?: string) {}

  async build(input: NarrationScriptInput): Promise<NarrationScript> {
    const beats = buildCaptionBeats(input.chunks.map((chunk) => ({
      id: chunk.chunkId,
      index: 0,
      audioPath: "",
      status: "DONE" as const,
      startedAt: "",
      recapCaption: chunk.caption,
      imagePath: chunk.imagePath,
    })));
    const segments = await runNarrationPass(this.llm, beats, input.language, input.maxScriptChars, this.model, input.secondsPerImage);
    return { script: renderScript(segments), segments };
  }
}

// Intentional Russian: this is the user-facing bridge sentence narrated for the Russian recap language.
const NO_CAPTION_BRIDGE: Record<string, string> = {
  ru: "И вот что случилось дальше.",
};

/**
 * Fallback used only until the real narration builder (the real narration-builder work) lands:
 * concatenates each chunk's caption verbatim, in order, with a neutral
 * bridging line for images that have no caption (decision doc §1 edge
 * case). Segments always stay one-per-image — RecapSegment maps exactly one
 * imagePath, and the slideshow must never skip a picture the players saw —
 * so instead of the doc's "merge adjacent captions" cap strategy (which
 * would drop images from a single merged segment), this shrinks each
 * caption proportionally to fit the cap when the concatenated script is too
 * long. The real narration builder can implement the doc's literal merge
 * behaviour while still emitting one manifest slide per image (e.g. by
 * having two adjacent slides share one narration segment's time window);
 * that refinement is out of scope for this stub.
 */
export class StubCaptionNarrationScriptSource implements NarrationScriptSource {
  async build(input: NarrationScriptInput): Promise<NarrationScript> {
    const bridge = NO_CAPTION_BRIDGE[input.language] ?? NO_CAPTION_BRIDGE.ru;
    const segments: Omit<RecapSegment, "startMs" | "durationMs">[] = input.chunks
      .filter((c) => c.imagePath)
      .map((c) => ({ chunkId: c.chunkId, text: c.caption?.trim() || bridge, imagePath: c.imagePath }));

    const shrunk = shrinkToFitCap(segments, input.maxScriptChars);
    const script = shrunk.map((s) => s.text).join(" ");
    return { script, segments: shrunk };
  }
}

/**
 * Proportionally truncates every segment's text (at a sentence/word
 * boundary where possible) so the joined script fits maxChars, preserving
 * one segment per image — see StubCaptionNarrationScriptSource's doc
 * comment for why this replaces the decision doc's "merge" strategy here.
 */
export function shrinkToFitCap(
  segments: Omit<RecapSegment, "startMs" | "durationMs">[],
  maxChars: number,
): Omit<RecapSegment, "startMs" | "durationMs">[] {
  const totalChars = segments.reduce((sum, s) => sum + s.text.length, 0) + Math.max(0, segments.length - 1);
  if (totalChars <= maxChars || segments.length === 0) return segments;

  const overhead = Math.max(0, segments.length - 1); // joining spaces
  const budgetPerSegment = Math.max(20, Math.floor((maxChars - overhead) / segments.length));
  return segments.map((s) => ({ ...s, text: truncateAtBoundary(s.text, budgetPerSegment) }));
}

function truncateAtBoundary(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  const cut = text.slice(0, maxLen);
  const lastSentence = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
  if (lastSentence > maxLen * 0.5) return cut.slice(0, lastSentence + 1);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > maxLen * 0.5 ? cut.slice(0, lastSpace) : cut).trim();
}
