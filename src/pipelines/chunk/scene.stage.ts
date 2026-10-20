import { runAnalyst, type AnalystResult, type SceneAnalysisInput } from "../../llm/scene-analysis.js";
import type { PromptFile } from "../../llm/prompts.js";
import type { Stage, StageRunResult } from "../core/stage.js";
import type { StageContext } from "../core/context.js";

/**
 * Analyst call (Call A). Factory, not a plain object: `version` is the
 * loaded prompt file's own `version: N` header (see prompts.ts), not a
 * hardcoded string — a prompt edit must invalidate stage_results replay for
 * chunks analyzed under the old prompt, same as SceneAnalysis.promptVersion
 * already tracks today.
 */
export function makeSceneStage(prompt: PromptFile): Stage<SceneAnalysisInput, AnalystResult> {
  return {
    pipeline: "chunk",
    id: "scene",
    version: prompt.version,
    async run(input, ctx: StageContext): Promise<StageRunResult<AnalystResult>> {
      const result = await runAnalyst(ctx.llm, input, prompt);
      return { output: result, model: result.callModel, costUsd: result.costUsd };
    },
  };
}
