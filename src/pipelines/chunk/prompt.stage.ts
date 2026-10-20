import { runPromptWriter, type PromptWriterInput, type PromptWriterResult } from "../../llm/scene-analysis.js";
import type { PromptFile } from "../../llm/prompts.js";
import type { Stage, StageRunResult } from "../core/stage.js";
import type { StageContext } from "../core/context.js";

/** Prompt-writer call (Call B) — see scene.stage.ts's doc comment for why `version` tracks the prompt file's own version instead of a hardcoded string. */
export function makePromptStage(prompt: PromptFile): Stage<PromptWriterInput, PromptWriterResult> {
  return {
    pipeline: "chunk",
    id: "prompt",
    version: prompt.version,
    async run(input, ctx: StageContext): Promise<StageRunResult<PromptWriterResult>> {
      const result = await runPromptWriter(ctx.llm, input, prompt);
      return { output: result, model: result.callModel, costUsd: result.costUsd };
    },
  };
}
