import type { PgBoss } from "pg-boss";
import type pg from "pg";
import type { LLMProvider } from "../llm/provider.js";
import type { CampaignGraphManager } from "../facts/graph-manager.js";
import { extractSessionFacts } from "../facts/session-facts.js";
import { QUEUES } from "./boss.js";
import type { SpendGate } from "../identity/edition.js";

export interface FactsExtractJobData {
  campaignId: string;
  sessionId: string;
  roster: string[];
  language: string;
  extractorModel?: string;
  reducerModel?: string;
}

export interface FactsExtractDeps {
  pool: pg.Pool;
  campaignsDir: string;
  llm: LLMProvider;
  graph: CampaignGraphManager;
  spendGate?: SpendGate;
}

/**
 * ADR §3.1 `facts.extract`: singletonKey `session:<id>` — extractSessionFacts
 * itself is already fully DB-driven (no live SessionManager dependency), so
 * the handler is a direct call-through. Idempotency is enforced two ways:
 * pg-boss's singleton policy (at most one active job per session at a time)
 * plus extractSessionFacts's own fact_extraction_last_chunk_index watermark
 * (a second run after the first already advanced it is a no-op), matching
 * S6 in the ADR's state inventory.
 */
export async function registerFactsExtract(boss: PgBoss, deps: FactsExtractDeps): Promise<void> {
  await boss.createQueue(QUEUES.factsExtract, { policy: "singleton", retryLimit: 2, retryDelay: 60 });
  await boss.work<FactsExtractJobData>(QUEUES.factsExtract, async ([job]) => {
    const { campaignId, sessionId, roster, language, extractorModel, reducerModel } = job.data;
    await extractSessionFacts(deps.pool, deps.campaignsDir, deps.llm, deps.graph, campaignId, sessionId, {
      extractor: extractorModel,
      reducer: reducerModel,
    }, roster, language, deps.spendGate);
  });
}

export async function enqueueFactsExtract(boss: PgBoss, data: FactsExtractJobData): Promise<void> {
  await boss.send(QUEUES.factsExtract, data, { singletonKey: `session:${data.sessionId}` });
}
