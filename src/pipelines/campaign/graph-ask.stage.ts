import { askGraph } from "../../facts/ask.js";
import type { CampaignGraph } from "../../facts/types.js";
import type { Stage, StageRunResult } from "../core/stage.js";
import type { StageContext } from "../core/context.js";

export interface GraphAskInput {
  graph: CampaignGraph;
  question: string;
  language?: string;
}

export interface GraphAskOutput {
  answer: string;
  contextChars: number;
  pruned: boolean;
}

/** Whole-campaign-graph Q&A (see src/facts/ask.ts for the actual prompt/pruning logic — this is just the Stage adapter so the call goes through the runner's stage_results + generation_costs bookkeeping instead of index.ts recording generation_costs by hand). */
export const graphAskStage: Stage<GraphAskInput, GraphAskOutput> = {
  pipeline: "campaign",
  id: "graph-ask",
  version: "1",
  async run(input, ctx: StageContext): Promise<StageRunResult<GraphAskOutput>> {
    const result = await askGraph(ctx.llm, input.graph, input.question, ctx.resolveModel(), input.language);
    return {
      output: { answer: result.answer, contextChars: result.contextChars, pruned: result.pruned },
      model: result.model,
      costUsd: result.costUsd,
    };
  },
};
