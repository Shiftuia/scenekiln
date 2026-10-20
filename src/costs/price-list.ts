/**
 * Single source of truth for per-unit provider prices used by both the
 * pre-call reserve (src/config.ts's generationReserveUsd stays a separate,
 * deliberately conservative ceiling) and the pricing calculator
 * (src/billing/pricing-calculator.ts). All amounts are integer MICRO-USD
 * (1 USD = 1_000_000 micros, same unit as billing/ledger.ts) — never float,
 * for the same reason the ledger avoids it (accumulating rounding error,
 * non-deterministic equality in tests).
 *
 * These are catalogue list prices actually billed by the provider as of the
 * date noted per line (checked via OpenRouter's own model pages, same
 * verification standard as model-capabilities.ts and config.ts's model
 * comments) — NOT what a real call costs today (that's generation_costs,
 * the provider's own usage.cost). When the provider's real cost drifts from
 * this list, the calculator's estimate drifts with it until this file is
 * updated; it never silently reads 0 for an unknown price (see
 * costs/cost-recorder.ts's own NULL-vs-0 distinction, same principle here).
 */

import { usdToMicros } from "./money.js";

export const PRICE_LIST = {
  /** bytedance-seed/seedream-5-0-lite output price (openrouter.ai/bytedance-seed/seedream-5-0-lite, checked 2026-09-27) — matches config.ts's imageModel comment. Input/reference images are free on this model. */
  imagePerImageMicros: usdToMicros(0.035),

  /** microsoft/mai-transcribe-2, $0.10/hour of audio (openrouter.ai/microsoft/mai-transcribe-2, checked 2026-09-27) — matches config.ts's transcriptionModel default. */
  transcriptionPerHourMicros: usdToMicros(0.1),

  /**
   * google/gemini-3.1-flash-lite (analystModel/factExtraction/graphQa default), $0.25/$1.50 per
   * 1M input/output tokens (openrouter.ai/google/gemini-3.1-flash-lite/pricing, checked
   * 2026-09-27). Scene analysis + fact extraction run once per chunk on roughly the chunk's own
   * transcript; assumed ~3000 input + 400 output tokens per chunk (a 10-minute chunk's transcript
   * plus prompt scaffolding) — an explicit assumption, not a measured average, until
   * generation_costs has enough analyst-call rows to replace it (see typical-game.ts).
   */
  llmInputPerMillionTokensMicros: usdToMicros(0.25),
  llmOutputPerMillionTokensMicros: usdToMicros(1.5),
  assumedAnalystInputTokensPerChunk: 3000,
  assumedAnalystOutputTokensPerChunk: 400,
  /** One 10-minute chunk per config.ts's default audioChunkDurationSeconds — the calculator's "per hour" rate divides by this. */
  chunkMinutes: 10,

  /**
   * google/gemini-3.8-flash-tts (ttsModel default), $0.50/1M text input tokens, $9.00/1M audio
   * output tokens; audio output is billed at a fixed 25 tokens/second of synthesized audio per
   * Google's own Gemini API docs (ai.google.dev/gemini-api/docs/models/gemini-3.8-flash-tts,
   * checked 2026-09-27) — so $9 * 25 / 1_000_000 = $0.000225/second of recap audio. Text input
   * (the narration script itself) is small relative to audio output and folded into
   * recapScriptLlmInputTokensPerImage below rather than given its own per-second rate.
   */
  ttsPerSecondAudioMicros: usdToMicros(9 * 25 / 1_000_000),
  /** recapNarrationModel (same gemini-3.1-flash-lite-class pricing) writing one narration beat per recapped image — assumed short (~40 input incl. caption/context, ~60 output tokens/segment). */
  recapScriptLlmInputTokensPerImage: 40,
  recapScriptLlmOutputTokensPerImage: 60,
} as const;

/** Rounds up to the nearest whole cent (100 micros) — never down, so the platform's naming of a price never underquotes itself (same ceiling convention as billing/ledger.ts §2 round-up-in-platform's-favor). */
export function ceilToCentMicros(micros: number): number {
  return Math.ceil(micros / 10_000) * 10_000;
}
