import type { StageContext } from "./context.js";

/** One versioned unit of pipeline work: input -> output, no side effects of its own — persistence/cost/retry all live in the runner, never in a stage's `run()` (see runner.ts's doc comment). */
export interface Stage<I, O> {
  /** Which pipeline this stage belongs to ("chunk" | "session" | "campaign") — part of the stage_results replay key, alongside id/version. */
  pipeline: string;
  /** Stable id within its pipeline (e.g. "transcribe", "scene", "fact-map") — part of the stage_results replay key. */
  id: string;
  /** Bumped whenever the stage's prompt/logic changes meaningfully — part of the replay key, so an old saved result is never silently replayed against new logic. */
  version: string;
  run(input: I, ctx: StageContext): Promise<StageRunResult<O>>;
}

export interface StageRunResult<O> {
  output: O;
  /** Model id actually used, when this stage made a paid call; null for a stage with no model call (e.g. graph-ask's context builder) or when the provider didn't report one. */
  model?: string | null;
  /** Provider-billed cost in USD; null = provider didn't report a cost for this call (unknown, never guessed) — see GenerationCostInput's doc comment for the same distinction. */
  costUsd?: number | null;
}

