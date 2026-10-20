import type pg from "pg";
import { usdToMicros, parseMicros } from "../costs/money.js";

/**
 * "Typical game" cost estimate for the pricing page's headline number
 * ("Типичная игра ≈ $X"). Two sources, in order of preference:
 *  1. Real data — average real provider cost per completed, non-test
 *     session, computed from generation_costs (never a price-list guess),
 *     once enough sessions exist to be a believable average.
 *  2. A config default ($1.92/4h, from the research note's historical
 *     input — docs/architecture.md and 2026-09-scenekiln-visualization-
 *     and-pricing.md §"Анализ вариантов") when the sample is too small.
 *
 * Either way the caller must label which source produced the number (see
 * TypicalGameEstimate.source) — the task brief is explicit that an
 * under-sampled estimate must never be presented as a measured statistic.
 */
export interface TypicalGameEstimate {
  source: "measured" | "estimated";
  /** Number of real completed-session rows the "measured" average was computed from; 0 when source is "estimated". */
  sampleSize: number;
  providerCostMicros: number;
  /** providerCostMicros broken down by call-type group, in the same units — sums to providerCostMicros (or close, after independent per-group rounding). */
  breakdown: { label: string; providerCostMicros: number }[];
}

/** Minimum completed-session sample before "measured" is used instead of the config default — low enough to react to real data quickly, high enough that one unusually cheap/expensive session doesn't swing the headline number. */
export const MIN_SAMPLE_SESSIONS = 5;

/** Groups generation_costs.call_type into the page's four named line items (transcription / scene analysis & graph / scene images / recap narration & voice) — mirrors pricing-calculator.ts's own grouping so the two paths read the same to a user comparing them. */
const CALL_TYPE_GROUPS: Record<string, string> = {
  stt: "Transcription",
  analyst: "Scene analysis & graph",
  prompt_writer: "Scene analysis & graph",
  fact_extraction: "Scene analysis & graph",
  fact_reduction: "Scene analysis & graph",
  graph_qa: "Scene analysis & graph",
  speaker_attribution: "Scene analysis & graph",
  rollcall_validation: "Scene analysis & graph",
  image: "Scene images",
  visual_card: "Scene images",
  character_reference: "Scene images",
  story: "Recap narration & voice",
  tts: "Recap narration & voice",
};

const GROUP_LABELS = ["Transcription", "Scene analysis & graph", "Scene images", "Recap narration & voice"];

/**
 * Excludes test-mode sessions (game_sessions.test_mode), soft-deleted
 * sessions (deleted_at), and anything not yet ENDED — a session mid-play or
 * abandoned has no final cost. Only succeeded calls with a known cost
 * count (provider_cost_micros IS NOT NULL), matching spend-guard.ts's own
 * "unknown is not free" rule.
 */
export async function computeTypicalGameEstimate(
  pool: pg.Pool,
  defaults: { providerCostUsd: number },
): Promise<TypicalGameEstimate> {
  const sessionCountResult = await pool.query<{ count: string }>(
    `SELECT COUNT(*) AS count FROM game_sessions
     WHERE lifecycle = 'ENDED' AND test_mode = false AND deleted_at IS NULL AND recorded_seconds > 0`,
  );
  const sampleSize = Number(sessionCountResult.rows[0]?.count ?? 0);

  if (sampleSize < MIN_SAMPLE_SESSIONS) {
    const providerCostMicros = usdToMicros(defaults.providerCostUsd);
    return {
      source: "estimated",
      sampleSize: 0,
      providerCostMicros,
      // Config default has no real per-feature split; show it all under one line rather than inventing a breakdown (task brief: "не прикреплять выдуманную разбивку к фиксированному итогу").
      breakdown: [{ label: "Estimated (not enough completed sessions yet)", providerCostMicros }],
    };
  }

  const rows = await pool.query<{ call_type: string; total: string }>(
    `SELECT gc.call_type, SUM(gc.provider_cost_micros) AS total
     FROM generation_costs gc
     JOIN game_sessions gs ON gs.id = gc.session_id
     WHERE gs.lifecycle = 'ENDED' AND gs.test_mode = false AND gs.deleted_at IS NULL AND gs.recorded_seconds > 0
       AND gc.succeeded = true AND gc.provider_cost_micros IS NOT NULL
     GROUP BY gc.call_type`,
  );

  const totalsByGroup = new Map<string, number>(GROUP_LABELS.map((label) => [label, 0]));
  let totalMicros = 0;
  for (const row of rows.rows) {
    const label = CALL_TYPE_GROUPS[row.call_type] ?? "Other";
    const micros = parseMicros(row.total);
    totalMicros = parseMicros(totalMicros + micros);
    totalsByGroup.set(label, parseMicros((totalsByGroup.get(label) ?? 0) + micros));
  }

  const breakdown = [...totalsByGroup.entries()]
    .filter(([, micros]) => micros > 0)
    .map(([label, micros]) => ({ label, providerCostMicros: Math.round(micros / sampleSize) }));

  return {
    source: "measured",
    sampleSize,
    providerCostMicros: Math.round(totalMicros / sampleSize),
    breakdown,
  };
}
