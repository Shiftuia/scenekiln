import type { PgBoss } from "pg-boss";
import { RecapStore } from "../recap/recap-store.js";
import { QUEUES } from "./boss.js";

export interface RecapGenerateJobData {
  campaignId: string;
  sessionId: string;
}

/**
 * ADR §3.1 `recap.generate`: singletonKey `session:<id>`. RecapStore.trigger
 * already dedups in-process via its `inFlight` map (S5 in the ADR); the
 * pg-boss singleton policy extends that same guarantee across replicas so
 * two pods can't both synthesize the same recap (double TTS+LLM spend).
 * The handler calls generateRecap directly (not RecapStore.trigger, which
 * is designed to return immediately and let the caller poll status) so a
 * job failure surfaces to pg-boss's retry/backoff instead of being
 * swallowed by RecapStore's fire-and-forget `.catch(() => undefined)`.
 */
export async function registerRecapGenerate(boss: PgBoss, recap: RecapStore): Promise<void> {
  await boss.createQueue(QUEUES.recapGenerate, { policy: "singleton", retryLimit: 2 });
  await boss.work<RecapGenerateJobData>(QUEUES.recapGenerate, async ([job]) => {
    await recap.generateNow(job.data.campaignId, job.data.sessionId);
  });
}

export async function enqueueRecapGenerate(boss: PgBoss, data: RecapGenerateJobData): Promise<void> {
  await boss.send(QUEUES.recapGenerate, data, { singletonKey: `session:${data.sessionId}` });
}
