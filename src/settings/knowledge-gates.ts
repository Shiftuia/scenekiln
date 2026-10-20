import type { GlobalSettings } from "../types.js";

/**
 * Pure "should this pipeline run" decision for the two independent knowledge
 * pipelines (ADR 0003).
 * Knowledge graph is disabled by default since 2026-10-08 (ADR 0003) — an unset value
 * means off (=== true is required to run).
 * Knowledge cards default to enabled (undefined/true), only an explicit false
 * turns that pipeline off.
 * Pulled out of src/index.ts's enqueue closures so the 4 flag combinations
 * are unit-testable without a running server/DB.
 */
export function knowledgeGraphShouldRun(settings: Pick<GlobalSettings, "knowledgeGraphEnabled">): boolean {
  return settings.knowledgeGraphEnabled === true;
}

export function knowledgeCardsShouldRun(settings: Pick<GlobalSettings, "knowledgeCardsEnabled">): boolean {
  return settings.knowledgeCardsEnabled !== false;
}

/**
 * Knowledge v2 layer 1 (session notes, ADR 0003, K2) is disabled by default —
 * an unset value means off (=== true is required to run).
 */
export function knowledgeNotesShouldRun(settings: Pick<GlobalSettings, "knowledgeNotesEnabled">): boolean {
  return settings.knowledgeNotesEnabled === true;
}
