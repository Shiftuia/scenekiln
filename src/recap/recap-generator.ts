import type pg from "pg";
import type { RecapRecord, RecapSegment } from "../types.js";
import { getRecapSessionContext, updateRecapRecord } from "../session/session-manager.js";
import type { NarrationScriptSource } from "./script-source.js";
import type { TtsProvider } from "../tts/provider.js";
import type { ObjectStore } from "../storage/object-store.js";
import type { DurationProbe } from "../pipeline/chunk-guard.js";
import { probeAudioDuration } from "../pipeline/chunk-guard.js";
import { synthesizeSegments } from "./segment-audio.js";
import { recordGenerationCost } from "../costs/cost-recorder.js";
import { usdToMicros, parseMicros } from "../costs/money.js";

export class RecapGenerationError extends Error {
  /** True when the failure is worth retrying automatically (network blip, provider 5xx) vs a structural problem (0 images). Mirrors the retriable-error convention chunk-processor already uses via status FAILED + a retry affordance. */
  constructor(message: string, public readonly retriable: boolean) {
    super(message);
  }
}

export interface RecapGeneratorDeps {
  pool: pg.Pool;
  campaignsDir: string;
  objectStore: ObjectStore;
  tts: TtsProvider;
  scriptSource: NarrationScriptSource;
  ttsVoice: string;
  ttsInstructions?: string;
  ttsResponseFormat?: string;
  maxScriptChars: number;
  languageDefault: string;
  /** Card 1: target seconds each image stays on screen (5–10s range) — bounds each narration segment's length. Also card 2's silent-fallback slide length when a segment's audio never synthesizes. Defaults to 7s when omitted. */
  secondsPerImage?: number;
  probeAudioDuration?: DurationProbe;
  /** Test seam: overrides segment-audio.ts's real 5s/20s retry backoff. */
  segmentRetryDelaysMs?: number[];
  /** Test seam: replaces the real timer between per-segment retries. */
  segmentRetrySleep?: (ms: number) => Promise<void>;
}

/**
 * Orchestrates one session's recap: build the narration script, synthesize
 * one audio clip per image segment (card 2 — not one shared file with
 * timings guessed by character count), and persist the result —
 * idempotently cached on game_sessions.recap (see decision doc §4: a
 * second request must be served from the cache, never re-synthesized).
 * Callers should run this fire-and-forget from the API layer (see
 * src/recap/recap-store.ts), the same async-job pattern chunk-processor and
 * extractSessionFacts already use, since TTS calls can take several seconds
 * and both configured providers were observed returning transient 502s
 * during the decision-doc research.
 */
export async function generateRecap(deps: RecapGeneratorDeps, campaignId: string, sessionId: string): Promise<RecapRecord> {
  const initial = await getRecapSessionContext(deps.pool, deps.campaignsDir, campaignId, sessionId);
  if (!initial) throw new RecapGenerationError("Session not found.", false);
  if (initial.recap?.status === "READY") return initial.recap; // cache hit — never re-synthesize.

  const imagedChunks = initial.chunks.filter((c) => c.imagePath && !c.offTopic);
  if (imagedChunks.length === 0) {
    throw new RecapGenerationError("Session has no images; nothing to narrate.", false);
  }

  // Campaign language at generation time wins over the session's recorded
  // language: recap narration is read by a human now, not archived speech
  // (fact-extraction-analysis.md §1 — "each call reads campaign.language at
  // call time"). Falls back through session.language then the hard default
  // only for pre-migration rows that predate campaign-level language.
  const language = initial.campaignLanguage ?? initial.language ?? deps.languageDefault;
  const secondsPerImage = deps.secondsPerImage ?? 7;

  try {
    await updateRecapRecord(deps.pool, initial.dbId, { status: "GENERATING_SCRIPT", requestedAt: new Date().toISOString(), error: undefined });

    const { script, segments } = await deps.scriptSource.build({
      chunks: imagedChunks.map((c) => ({ chunkId: c.id, caption: c.story?.events.length
        ? c.story.events.map((event) => `${event.who.join(", ")} ${event.action}`).join("; ") : c.recapCaption, imagePath: c.imagePath })),
      language,
      maxScriptChars: deps.maxScriptChars,
      secondsPerImage,
    });
    if (!script.trim()) {
      throw new RecapGenerationError("Narration script came back empty.", true);
    }

    await updateRecapRecord(deps.pool, initial.dbId, { status: "GENERATING_AUDIO", script, segments: segments.map((s) => ({ ...s })) });

    const synthesized = await synthesizeSegments(segments, {
      tts: deps.tts,
      objectStore: deps.objectStore,
      campaignsDir: deps.campaignsDir,
      probeAudioDuration: deps.probeAudioDuration ?? probeAudioDuration,
      voice: deps.ttsVoice,
      instructions: deps.ttsInstructions,
      responseFormat: deps.ttsResponseFormat,
      language,
      secondsPerImage,
      campaignId,
      sessionId,
      retryDelaysMs: deps.segmentRetryDelaysMs,
      sleep: deps.segmentRetrySleep,
    });

    const durationMs = synthesized.reduce((sum, s) => sum + s.durationMs, 0);
    const finalSegments: RecapSegment[] = synthesized.map(({ model: _model, costUsd: _costUsd, mimeType: _mimeType, failed: _failed, ...segment }) => segment);
    // Representative model/cost for the record's summary fields — a mixed
    // primary/fallback recap (some segments succeeded on the primary,
    // one fell through to the fallback after retries) still needs one
    // "what actually narrated this" value; the first successful segment's
    // model stands in for that, same as before this only ever came from
    // one whole-recap call.
    const ttsModelUsed = synthesized.find((s) => !s.failed && s.model)?.model;
    const totalCostMicros = synthesized.reduce((sum, s) => parseMicros(sum + (s.costUsd == null ? 0 : usdToMicros(s.costUsd))), 0);

    const record: RecapRecord = {
      status: "READY",
      script,
      segments: finalSegments,
      durationMs,
      ttsProvider: "openrouter",
      ttsModel: ttsModelUsed,
      ttsVoice: deps.ttsVoice,
      costUsd: totalCostMicros > 0 ? totalCostMicros / 1_000_000 : undefined,
      requestedAt: initial.recap?.requestedAt ?? new Date().toISOString(),
      generatedAt: new Date().toISOString(),
    };
    await updateRecapRecord(deps.pool, initial.dbId, record);

    // Card 2: cost is recorded per segment (one TTS attempt = one row),
    // not once for the whole recap — matches every other per-call spend in
    // generation_costs. Segments whose text was empty (silent bridging
    // lines) never called TTS at all, so there's nothing to record for them.
    for (const s of synthesized) {
      if (!s.text.trim()) continue;
      await recordGenerationCost(deps.pool, {
        campaignId,
        sessionId: initial.dbId,
        callType: "tts",
        model: s.model ?? deps.ttsVoice,
        costUsd: s.costUsd ?? null,
        succeeded: !s.failed,
      });
    }
    logRecapCost(campaignId, sessionId, record);
    return record;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await updateRecapRecord(deps.pool, initial.dbId, { status: "FAILED", error: message }).catch(() => undefined);
    throw err instanceof RecapGenerationError ? err : new RecapGenerationError(message, true);
  }
}

/** Per-recap cost logging (decision doc §4: "log per-recap cost" is an explicit requirement of the free-tier promise, so spend stays visible even though it's never charged). */
function logRecapCost(campaignId: string, sessionId: string, record: RecapRecord): void {
  console.log(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      event: "recap.generated",
      campaignId,
      sessionId,
      ttsModel: record.ttsModel,
      durationMs: record.durationMs,
      costUsd: record.costUsd ?? null,
    }),
  );
}
