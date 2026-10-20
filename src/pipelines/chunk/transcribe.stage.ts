import type { TranscriptionProvider, TranscribeRequest, TranscribeResult } from "../../transcription/provider.js";
import type { Stage, StageRunResult } from "../core/stage.js";

/** Thin Stage adapter around the configured TranscriptionProvider — the provider call itself is unchanged; this only routes it through runStage's stage_results/generation_costs bookkeeping (ADR 0002 §3). Factory (not a plain object) because the provider is chosen at process-startup, unlike graph-ask which gets its model access through StageContext.llm. */
export function makeTranscribeStage(transcription: TranscriptionProvider): Stage<TranscribeRequest, TranscribeResult> {
  return {
    pipeline: "chunk",
    id: "transcribe",
    version: "1",
    async run(input): Promise<StageRunResult<TranscribeResult>> {
      const result = await transcription.transcribe(input);
      return { output: result, model: result.model ?? null, costUsd: result.costUsd };
    },
  };
}
