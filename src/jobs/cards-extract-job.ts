import type { PgBoss } from "pg-boss";
import type pg from "pg";
import type { LLMProvider } from "../llm/provider.js";
import type { EntityCardManager } from "../cards/card-manager.js";
import { extractSessionCardsForSession } from "../cards/session-cards.js";
import { QUEUES } from "./boss.js";
import type { SpendGate } from "../identity/edition.js";

export interface CardsExtractJobData {
  campaignId: string;
  sessionId: string;
  language: string;
  model?: string;
}

export interface CardsExtractDeps {
  pool: pg.Pool;
  llm: LLMProvider;
  cardManager: EntityCardManager;
  spendGate?: SpendGate;
}

/** Same singleton-per-session + watermark idempotency contract as `facts.extract` (see facts-extract-job.ts), independent queue so disabling one pipeline never stalls the other. */
export async function registerCardsExtract(boss: PgBoss, deps: CardsExtractDeps): Promise<void> {
  await boss.createQueue(QUEUES.cardsExtract, { policy: "singleton", retryLimit: 2, retryDelay: 60 });
  await boss.work<CardsExtractJobData>(QUEUES.cardsExtract, async ([job]) => {
    const { campaignId, sessionId, language, model } = job.data;
    await extractSessionCardsForSession(deps.pool, deps.llm, deps.cardManager, campaignId, sessionId, model, language, deps.spendGate);
  });
}

export async function enqueueCardsExtract(boss: PgBoss, data: CardsExtractJobData): Promise<void> {
  await boss.send(QUEUES.cardsExtract, data, { singletonKey: `session:${data.sessionId}` });
}
