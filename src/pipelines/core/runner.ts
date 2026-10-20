import type pg from "pg";
import type { Stage } from "./stage.js";
import type { StageContext } from "./context.js";
import { findStageResult, hashStageInput, saveStageResult, type StageResultKey, type StageScope } from "./results.js";
import { recordGenerationCost, type GenerationCostInput } from "../../costs/cost-recorder.js";

export interface RunStageOptions {
  pool?: pg.Pool;
  /** callType for the generation_costs row, when the stage made a paid call — see cost-recorder.ts's enum. Required whenever the stage may set costUsd/model, since generation_costs.call_type has no "unknown" value. */
  costCallType?: GenerationCostInput["callType"];
  /** true = skip a saved stage_results row and always re-run (facts:rebuild --fresh-map, pipeline:rerun --paid without --from-saved). Default false: replay a matching prior success instead of re-calling the model. */
  forceRerun?: boolean;
  /**
   * true = always write a generation_costs row when costCallType is set,
   * even if the stage reported neither a model nor a cost (default
   * condition: `result.model || result.costUsd !== undefined`). Existing
   * call sites this framework is replacing (chunk-processor's logCost,
   * index.ts's askCampaignGraph) always wrote a row unconditionally on
   * success — set this when wiring one of those in, to keep the row exactly
   * as it was before (see ADR 0002 §3).
   */
  forceRecordCost?: boolean;
}

export interface RunStageResult<O> {
  output: O;
  /** true when this ran from a saved stage_results row rather than calling the stage. */
  replayed: boolean;
  /** Model id actually used and its billed cost, mirroring StageRunResult — surfaced here for callers (e.g. index.ts's askCampaignGraph) that report cost/model back to their own caller. undefined/null follow the same "provider didn't report" convention as StageRunResult/GenerationCostInput. */
  model?: string | null;
  costUsd?: number | null;
  /** ID of the inserted generation_costs row (for images.generation_cost_id / caller linkage), or undefined if not recorded / failed. */
  generationCostId?: number;
}

/**
 * The ONLY place that calls a stage's run(), persists stage_results +
 * generation_costs, and measures duration — a stage itself never writes
 * either table (see stage.ts's doc comment and ADR item "Стоимость пишет
 * только runner"). Idempotent by design: a prior successful run for the
 * exact same (scope, stage, version, input) is replayed instead of
 * re-calling the model/provider, unless forceRerun is set.
 */
export async function runStage<I, O>(
  stage: Stage<I, O>,
  input: I,
  scope: StageScope,
  ctx: StageContext,
  opts: RunStageOptions = {},
): Promise<RunStageResult<O>> {
  const inputHash = hashStageInput(input);
  const key: Omit<StageResultKey, "output" | "model" | "costUsd" | "durationMs" | "status" | "error"> = {
    ...scope,
    pipeline: stage.pipeline,
    stage: stage.id,
    stageVersion: stage.version,
    inputHash,
  };

  if (!opts.forceRerun && opts.pool) {
    const saved = await findStageResult<O>(opts.pool, key as StageResultKey);
    if (saved) return { output: saved.output, replayed: true, model: saved.model, costUsd: saved.costUsd };
  }

  const startedAt = ctx.now().getTime();
  try {
    const result = await stage.run(input, ctx);
    const durationMs = ctx.now().getTime() - startedAt;
    let generationCostId: number | undefined;
    if (opts.pool) {
      await saveStageResult(opts.pool, {
        ...key,
        output: result.output as unknown,
        model: result.model ?? null,
        costUsd: result.costUsd ?? null,
        durationMs,
        status: "ok",
        error: null,
      });
      if (opts.costCallType && (opts.forceRecordCost || result.model || result.costUsd !== undefined)) {
        // Awaited (not fire-and-forget): short-lived scripts like
        // pipeline-rerun.ts call pool.end() right after runStage returns,
        // which was racing this insert and silently dropping the cost row.
        generationCostId = await recordGenerationCost(opts.pool, {
          campaignId: scope.campaignId,
          sessionId: scope.sessionId,
          chunkIndex: scope.chunkIndex,
          callType: opts.costCallType,
          model: result.model ?? "unknown",
          costUsd: result.costUsd ?? null,
          succeeded: true,
        });
      }
    }
    return { output: result.output, replayed: false, model: result.model, costUsd: result.costUsd, generationCostId };
  } catch (err) {
    const durationMs = ctx.now().getTime() - startedAt;
    const message = err instanceof Error ? err.message : String(err);
    if (opts.pool) {
      await saveStageResult(opts.pool, { ...key, output: null, model: null, costUsd: null, durationMs, status: "error", error: message });
    }
    throw err;
  }
}


