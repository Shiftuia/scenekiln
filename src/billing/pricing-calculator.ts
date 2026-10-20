import { PRICE_LIST } from "../costs/price-list.js";

/**
 * Pure calculation core shared by the hosted /pricing page, the hosted
 * /api/public/pricing(/estimate) API, and the self-host settings-page cost
 * calculator (same component, same math, parameterised only by `mode` and
 * `rates` — see docs/pricing-calculator.md and the task brief's "one
 * calculator, parameterised by data" requirement). No DB/HTTP here so it is
 * trivially unit-testable and reusable from both server contexts.
 *
 * All money is integer MICRO-USD (1 USD = 1_000_000 micros), same unit as
 * billing/ledger.ts — never float. Every per-line multiplication rounds UP
 * (Math.ceil), the same "never let a fraction of a cent silently round in
 * the player's favour" convention billing/ledger.ts §... documents for its
 * own markup rounding — applied here too so a displayed estimate is never
 * lower than what the real ledger math would eventually charge.
 */
export interface CalculatorInput {
  /** Integer, sessions/month. */
  gamesPerMonth: number;
  /** Hours per session; fractional allowed (e.g. 3.5). */
  hoursPerGame: number;
  /** Average images generated per hour of play. */
  imagesPerHour: number;
  recapEnabled: boolean;
}

export interface CalculatorRates {
  /** Percent (e.g. 25 for 25%), applied to provider cost in "platform" mode. */
  markupPercent: number;
  /** Percent (e.g. 5 for 5%), applied to provider cost in "byo" mode (hosted-fee-on-top-of-own-key spend). */
  byoFeePercent: number;
}

/** "platform": full hosted billing, markupPercent applies. "byo": hosted account using the player's own OpenRouter key, byoFeePercent applies. "self-host": no platform fee at all (0%), the calculator shows provider cost only ("your own cost at your providers"). */
export type CalculatorMode = "platform" | "byo" | "self-host";

export interface CostBreakdownLine {
  label: string;
  providerCostMicros: number;
}

export interface CostBreakdown {
  lines: CostBreakdownLine[];
  /** Sum of lines[].providerCostMicros — what the provider itself is actually paid, regardless of who pays it (platform balance or the player's own key). */
  providerCostMicros: number;
  /**
   * What the platform charges on top of providerCostMicros for this mode:
   * markupPercent in "platform" mode, byoFeePercent in "byo" mode, always 0
   * in "self-host" mode. Never added to providerCostMicros twice — see
   * totalOutlayMicros's doc comment.
   */
  platformFeeMicros: number;
  /**
   * The player's real total outlay: providerCostMicros + platformFeeMicros,
   * in every mode. In "platform" mode this is the single balance debit the
   * player sees. In "byo" mode it is two separate real payments (their own
   * OpenRouter bill, directly to OpenRouter; our byoFeePercent charge on the
   * platform balance) that together equal this same number — the clarity
   * requirement is this total always being shown, not the provider cost
   * being billed through both paths.
   */
  totalOutlayMicros: number;
}

export class InvalidCalculatorInputError extends Error {}

const LIMITS = {
  gamesPerMonth: { min: 0, max: 60 },
  hoursPerGame: { min: 0, max: 12 },
  imagesPerHour: { min: 0, max: 20 },
};

export function validateCalculatorInput(input: CalculatorInput): void {
  for (const [key, { min, max }] of Object.entries(LIMITS) as [keyof typeof LIMITS, { min: number; max: number }][]) {
    const value = input[key];
    if (!Number.isFinite(value) || value < min || value > max) {
      throw new InvalidCalculatorInputError(`${key} must be a finite number between ${min} and ${max}`);
    }
  }
  if (!Number.isInteger(input.gamesPerMonth)) throw new InvalidCalculatorInputError("gamesPerMonth must be an integer");
}

function ceilMicros(value: number): number {
  return Math.ceil(value);
}

/** One game's provider-cost breakdown, in micros, before any platform fee. */
function perGameBreakdown(input: CalculatorInput): CostBreakdownLine[] {
  const chunkCount = Math.ceil((input.hoursPerGame * 60) / PRICE_LIST.chunkMinutes);
  const imageCount = Math.round(input.imagesPerHour * input.hoursPerGame);

  const transcriptionMicros = ceilMicros(input.hoursPerGame * PRICE_LIST.transcriptionPerHourMicros);

  const analysisPerChunkMicros =
    (PRICE_LIST.assumedAnalystInputTokensPerChunk / 1_000_000) * PRICE_LIST.llmInputPerMillionTokensMicros +
    (PRICE_LIST.assumedAnalystOutputTokensPerChunk / 1_000_000) * PRICE_LIST.llmOutputPerMillionTokensMicros;
  const analysisMicros = ceilMicros(analysisPerChunkMicros * chunkCount);

  const imagesMicros = ceilMicros(imageCount * PRICE_LIST.imagePerImageMicros);

  const recapScriptPerImageMicros =
    (PRICE_LIST.recapScriptLlmInputTokensPerImage / 1_000_000) * PRICE_LIST.llmInputPerMillionTokensMicros +
    (PRICE_LIST.recapScriptLlmOutputTokensPerImage / 1_000_000) * PRICE_LIST.llmOutputPerMillionTokensMicros;
  const recapAudioPerImageMicros = 7 /* recapSecondsPerImage default, config.ts */ * PRICE_LIST.ttsPerSecondAudioMicros;
  const recapMicros = input.recapEnabled ? ceilMicros((recapScriptPerImageMicros + recapAudioPerImageMicros) * imageCount) : 0;

  return [
    { label: "Transcription", providerCostMicros: transcriptionMicros },
    { label: "Scene analysis & graph", providerCostMicros: analysisMicros },
    { label: "Scene images", providerCostMicros: imagesMicros },
    { label: "Recap narration & voice", providerCostMicros: recapMicros },
  ];
}

export function feePercentForMode(mode: CalculatorMode, rates: CalculatorRates): number {
  if (mode === "platform") return rates.markupPercent;
  if (mode === "byo") return rates.byoFeePercent;
  return 0;
}

/** Full breakdown for one game (session). */
export function computeGameEstimate(input: CalculatorInput, mode: CalculatorMode, rates: CalculatorRates): CostBreakdown {
  validateCalculatorInput(input);
  const lines = perGameBreakdown(input);
  const providerCostMicros = lines.reduce((sum, line) => sum + line.providerCostMicros, 0);
  const feePercent = feePercentForMode(mode, rates);
  const platformFeeMicros = feePercent > 0 ? Math.ceil((providerCostMicros * feePercent) / 100) : 0;
  return { lines, providerCostMicros, platformFeeMicros, totalOutlayMicros: providerCostMicros + platformFeeMicros };
}

/** Full breakdown scaled to a month of play (gamesPerMonth games). */
export function computeMonthEstimate(input: CalculatorInput, mode: CalculatorMode, rates: CalculatorRates): CostBreakdown {
  const perGame = computeGameEstimate(input, mode, rates);
  const scale = (micros: number) => micros * input.gamesPerMonth;
  return {
    lines: perGame.lines.map((line) => ({ label: line.label, providerCostMicros: scale(line.providerCostMicros) })),
    providerCostMicros: scale(perGame.providerCostMicros),
    platformFeeMicros: scale(perGame.platformFeeMicros),
    totalOutlayMicros: scale(perGame.totalOutlayMicros),
  };
}
