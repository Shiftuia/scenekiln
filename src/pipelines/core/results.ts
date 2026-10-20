import { createHash } from "node:crypto";
import type pg from "pg";
import { usdToMicros, parseMicros } from "../../costs/money.js";

/** Stable hash of a stage's input, independent of key order — the replay lookup key alongside (scope, stage, version). */
export function hashStageInput(input: unknown): string {
  return createHash("sha256").update(stableStringify(input)).digest("hex");
}

/** JSON.stringify with object keys sorted, so {a:1,b:2} and {b:2,a:1} hash identically. Arrays keep their order (order is meaningful there). */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`).join(",")}}`;
}

/** Which chunk/session/campaign a stage_results row belongs to — chunk pipelines set all three, session/campaign pipelines omit chunkIndex/sessionId as appropriate. */
export interface StageScope {
  campaignId: string;
  sessionId?: number;
  chunkIndex?: number;
}

export interface StageResultKey extends StageScope {
  pipeline: string;
  stage: string;
  stageVersion: string;
  inputHash: string;
}

export interface StageResultRow<O = unknown> {
  output: O;
  model: string | null;
  costUsd: number | null;
  durationMs: number;
  createdAt: string;
}

export interface SaveStageResultInput<O = unknown> extends StageResultKey {
  output: O | null;
  model: string | null;
  costUsd: number | null;
  durationMs: number;
  status: "ok" | "error";
  error: string | null;
}

/** Never throws — a stage_results write failure must not break the stage it's recording (same convention as cost-recorder.ts). */
export async function saveStageResult(pool: pg.Pool, input: SaveStageResultInput): Promise<void> {
  try {
    await pool.query(
      `INSERT INTO stage_results (campaign_id, session_id, chunk_index, pipeline, stage, stage_version, input_hash, output, model, cost_usd, cost_micros, duration_ms, status, error)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [
        input.campaignId,
        input.sessionId ?? null,
        input.chunkIndex ?? null,
        input.pipeline,
        input.stage,
        input.stageVersion,
        input.inputHash,
        input.output !== null ? JSON.stringify(input.output) : null,
        input.model,
        input.costUsd,
        input.costUsd === null ? null : usdToMicros(input.costUsd),
        input.durationMs,
        input.status,
        input.error,
      ],
    );
  } catch (err) {
    console.error("[stage-results] failed to record stage result:", err);
  }
}

/** Latest successful run of this exact (scope, stage, version, input) — the replay path for `npm run pipeline:rerun --from-saved` and idempotent retries. undefined when nothing matches. */
export async function findStageResult<O = unknown>(pool: pg.Pool, key: StageResultKey): Promise<StageResultRow<O> | undefined> {
  const res = await pool.query<{ output: O; model: string | null; cost_micros: string | null; duration_ms: number; created_at: Date }>(
    `SELECT output, model, cost_micros, duration_ms, created_at FROM stage_results
     WHERE campaign_id = $1 AND pipeline = $2 AND stage = $3 AND stage_version = $4 AND input_hash = $5 AND status = 'ok'
     ORDER BY created_at DESC LIMIT 1`,
    [key.campaignId, key.pipeline, key.stage, key.stageVersion, key.inputHash],
  );
  const row = res.rows[0];
  if (!row) return undefined;
  return { output: row.output, model: row.model, costUsd: row.cost_micros === null ? null : parseMicros(row.cost_micros) / 1_000_000, durationMs: row.duration_ms, createdAt: row.created_at.toISOString() };
}
