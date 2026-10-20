import type pg from "pg";
import { usdToMicros } from "./money.js";
import { tallyGenerationCost } from "../billing/paid-operation.js";

/**
 * One row per provider call attempt (successful or not). `costUsd` is the
 * provider's own billed amount (OpenRouter's `usage.cost`) — never a
 * price-list estimate. `null` means the provider didn't report a cost for
 * this call (unknown), distinct from `0` (confirmed free); see the report
 * script and cost-capture design notes for why that distinction matters.
 * Never throws — a cost-logging failure must not break the actual pipeline.
 */
export interface GenerationCostInput {
  campaignId?: string;
  /** SessionManager.dbSessionId (game_sessions.id), not the human-readable slug. */
  sessionId?: number;
  chunkIndex?: number;
  callType: "stt" | "analyst" | "prompt_writer" | "image" | "visual_card" | "character_reference" | "fact_extraction" | "fact_reduction" | "story" | "graph_qa" | "tts" | "speaker_attribution" | "rollcall_validation" | "card_extraction" | "session_notes" | "campaign_core" | "knowledge_embed" | "knowledge_qa";
  model: string;
  costUsd: number | null;
  succeeded: boolean;
  usage?: unknown;
}

/** Returns the new row's id (for images.generation_cost_id), or undefined if the write failed — never throws (see the class doc comment). */
export async function recordGenerationCost(pool: pg.Pool, input: GenerationCostInput): Promise<number | undefined> {
  // A failed attempt with no reported cost was not billed; only a successful one with no cost is a true unknown.
  if (input.costUsd !== null || input.succeeded) tallyGenerationCost(input.costUsd === null ? null : usdToMicros(input.costUsd));
  try {
    const res = await pool.query<{ id: string }>(
      `INSERT INTO generation_costs (campaign_id, session_id, chunk_index, call_type, model, provider_cost_usd, provider_cost_micros, succeeded, usage)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
      [
        input.campaignId ?? null,
        input.sessionId ?? null,
        input.chunkIndex ?? null,
        input.callType,
        input.model,
        input.costUsd,
        input.costUsd === null ? null : usdToMicros(input.costUsd),
        input.succeeded,
        input.usage !== undefined ? JSON.stringify(input.usage) : null,
      ],
    );
    return res.rows[0] ? Number(res.rows[0].id) : undefined;
  } catch (err) {
    console.error("[cost-recorder] failed to record generation cost:", err);
    return undefined;
  }
}
