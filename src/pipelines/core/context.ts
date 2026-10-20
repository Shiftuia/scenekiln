import type { LLMProvider } from "../../llm/provider.js";
import type { SpendGate } from "../../identity/edition.js";

/**
 * Everything a stage's run() needs to make a model call — the single seam
 * for LLM access, model selection, cost accounting and logging (ADR 0002
 * §2). A stage never imports settings.ts, cost-recorder.ts or an LLM
 * provider directly; it only ever goes through this.
 */
export interface StageContext {
  llm: LLMProvider;
  /** Resolves this stage's configured model id (settings.json category -> model string, test-mode override applied) — see src/settings/model-resolver.ts. */
  resolveModel: () => string | undefined;
  /** Stable pseudonymous OpenRouter `user` id for this owner, when the stage's call should carry one. */
  openRouterUser?: string;
  logger: (message: string, level?: "info" | "warn" | "error") => void;
  /** Real wall-clock; a test seam only, defaults to Date.now in runStage's caller. */
  now: () => Date;
  /** Set when the caller wants this stage's paid call gated (chunk pipeline); undefined = ungated (facts/graph-ask run inside a job with no per-call reserve today). */
  paidGate?: { accountId: number; reserveUsd: number };
  spendGate?: SpendGate;
}
