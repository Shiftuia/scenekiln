import { z } from "zod";
import { zodToStrictJsonSchema } from "../../llm/json-schema.js";
import { parseStructuredOutput } from "../../llm/structured-repair.js";
import type { Stage, StageRunResult } from "../core/stage.js";
import type { StageContext } from "../core/context.js";
import type { SpeakerAttributionEntry } from "../../rollcall/trim-segments.js";

export type { SpeakerAttributionEntry } from "../../rollcall/trim-segments.js";


const confidence = z.enum(["high", "medium", "low"]);
const SpeakerAttributionSchema = z.object({
  speakers: z.array(z.object({ label: z.string(), character: z.string().nullable(), confidence })),
});
export type SpeakerAttributionOutput = z.infer<typeof SpeakerAttributionSchema> & {
  /** Which strategy actually produced this result — carried into the output (not just a log line) since consumers (story/graph/recap) may want to show "sourced from rollcall" vs "guessed from context" without re-deriving it. */
  strategy: "rollcall-prefix" | "llm-context";
  /**
   * Per-chunk rollcall quality verdict (set only for rollcall-prefix strategy).
   * "ok"       — rollcall map passed all quality checks
   * "degraded" — some checks failed (used filtered/verified subset of rollcall map)
   * "failed"   — fell back to llm-context because rollcall quality was too poor
   */
  quality?: "ok" | "degraded" | "failed";
  /** Human-readable reason strings for the quality verdict (debug / admin UI). */
  reasons?: string[];
};

const strictSchema = z.object({
  speakers: z.array(z.object({ label: z.string(), character: z.string().nullable(), confidence: z.string() })),
});

export interface RosterEntry {
  name: string;
  description?: string;
  playerName?: string;
}

export interface SpeakerAttributionInput {
  /** The chunk's own transcript (rollcall audio, if any, already trimmed out by trimPrefixSegments before this stage runs — see chunk-processor's wiring). */
  transcript: string;
  roster: RosterEntry[];
  language?: string;
  model?: string;
  openRouterUser?: string;
  /**
   * Present when a rollcall was recorded for this session/campaign and its
   * audio was prefixed onto this chunk before transcription — the already-
   * computed speaker->character map from trimPrefixSegments(), carried
   * straight through with no further model call (the rollcall-prefix
   * strategy's entire job already happened at trim time; this stage exists
   * so every consumer still reads speakers from ONE place regardless of
   * which strategy produced them). Absent selects the llm-context strategy.
   */
  rollcallSpeakerMap?: SpeakerAttributionEntry[];
  /**
   * Pre-computed chunk quality verdict from checkChunkRollcallQuality().
   * Carried through to the output so downstream consumers (story/graph/recap)
   * can flag degraded sessions without re-running quality checks.
   */
  rollcallQuality?: "ok" | "degraded" | "failed";
  /** Human-readable reasons list from checkChunkRollcallQuality(). */
  rollcallQualityReasons?: string[];
}

/** Caps every entry's confidence at "medium" — a rollcall good enough to trust at "high" was never in doubt, so a failed/degraded verdict (or the no-rollcall llm-context guess) must not carry that label forward (§2). */
function capConfidence(speakers: SpeakerAttributionOutput["speakers"]): SpeakerAttributionOutput["speakers"] {
  return speakers.map((s) => (s.confidence === "high" ? { ...s, confidence: "medium" as const } : s));
}

const SYSTEM_PROMPT = `You map anonymous "Speaker N" diarization labels in a transcript to named characters from a roster, using only what is said in the transcript (who addresses whom, who refers to themselves, context clues). Never guess: if you are not confident which roster character a given "Speaker N" is, set "character" to null and "confidence" to "low" rather than inventing a match. Respond with strict JSON only.`;

/**
 * chunk/speaker-attribution (ADR 0002, §4): resolves each
 * diarized "Speaker N" label in a chunk's transcript to a roster character,
 * behind one interface with two strategies selected by whether a rollcall
 * happened for this session:
 *
 * - rollcall-prefix: the mapping was already derived deterministically at
 *   trim time (trimPrefixSegments, from the rollcall samples' own
 *   self-introductions) — this stage just passes it through, no model call,
 *   no cost;
 * - llm-context: no rollcall on record, so an LLM reads the transcript
 *   against the roster and matches by meaning, with an explicit
 *   "not sure -> null" instruction (never conflated with rollcall's
 *   deterministic high-confidence matches).
 *
 * A future strategy (e.g. a provider with its own enrolled-voice matching)
 * plugs in by adding another branch here (or, if it needs its own model
 * call shape, its own sibling stage kept behind the same output contract) —
 * consumers (story/graph/recap) only ever read `speakers` off this stage's
 * stage_results row, never re-derive a mapping themselves.
 */
export function makeSpeakerAttributionStage(): Stage<SpeakerAttributionInput, SpeakerAttributionOutput> {
  return {
    pipeline: "chunk",
    id: "speaker-attribution",
    version: "2",
    async run(input, ctx: StageContext): Promise<StageRunResult<SpeakerAttributionOutput>> {
      if (input.rollcallSpeakerMap) {
        const quality = input.rollcallQuality;
        const speakers = quality === "degraded" ? capConfidence(input.rollcallSpeakerMap) : input.rollcallSpeakerMap;
        return {
          output: {
            speakers,
            strategy: "rollcall-prefix",
            quality,
            reasons: input.rollcallQualityReasons,
          },
          model: null,
          costUsd: null,
        };
      }
      const llmResult = await runLlmContext(input, ctx);
      // A rollcall was attempted but checkChunkRollcallQuality() judged it
      // "failed" (chunk-processor.ts clears rollcallSpeakerMap in that
      // case) — the quality verdict and reasons must still reach the
      // output so the UI's per-chunk triangle (§5) can
      // count this as a rollcall failure, not silently indistinguishable
      // from a session that never recorded a rollcall at all.
      if (input.rollcallQuality) {
        llmResult.output.quality = input.rollcallQuality;
        llmResult.output.reasons = input.rollcallQualityReasons;
        if (input.rollcallQuality === "failed") llmResult.output.speakers = capConfidence(llmResult.output.speakers);
      }
      return llmResult;
    },
  };
}


async function runLlmContext(input: SpeakerAttributionInput, ctx: StageContext): Promise<StageRunResult<SpeakerAttributionOutput>> {
  let usage: { model: string; costUsd: number | null; finishReason?: string } | undefined;
  const rosterText = input.roster.map((c) => `- ${c.name}${c.playerName ? ` (player: ${c.playerName})` : ""}${c.description ? `: ${c.description}` : ""}`).join("\n");
  const request = {
    system: SYSTEM_PROMPT,
    user: `LANGUAGE: ${input.language ?? "auto"}\nROSTER:\n${rosterText}\nTRANSCRIPT:\n${input.transcript}`,
    model: input.model ?? ctx.resolveModel(),
    openRouterUser: input.openRouterUser,
    jsonMode: true,
    jsonSchema: { name: "speaker_attribution", schema: zodToStrictJsonSchema(strictSchema) },
    temperature: 0.1,
    reasoningEffort: "minimal" as const,
    maxTokens: 800,
    onUsage: (info: { model: string; costUsd: number | null; finishReason?: string }) => { usage = info; },
  };
  const raw = await ctx.llm.complete(request);
  const { value: parsed } = await parseStructuredOutput({
    raw,
    schemaName: "Speaker attribution",
    schema: SpeakerAttributionSchema,
    finishReason: usage?.finishReason,
    // Worst case: nobody gets attributed. Never fail the chunk over this —
    // downstream (story/graph) already treats an empty/null-character
    // speakers list as "unknown", same as a genuine low-confidence guess.
    lenientCoerce: (candidate) => {
      const c = (candidate && typeof candidate === "object" ? candidate : {}) as Record<string, unknown>;
      return { speakers: Array.isArray(c.speakers) ? c.speakers : [] };
    },
  });
  return {
    output: { ...parsed, strategy: "llm-context" },
    model: usage?.model ?? input.model ?? null,
    costUsd: usage?.costUsd ?? null,
  };
}
