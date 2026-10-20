import { test } from "node:test";
import assert from "node:assert/strict";
import { registerRecapGenerate, enqueueRecapGenerate } from "./recap-generate-job.js";
import { RecapStore } from "../recap/recap-store.js";
import type { PgBoss } from "pg-boss";

function fakeBoss() {
  const calls: { createQueue?: [string, unknown]; work?: [string]; send?: [string, unknown, unknown] } = {};
  let handler: ((jobs: unknown[]) => Promise<void>) | undefined;
  const boss = {
    createQueue: async (name: string, opts: unknown) => { calls.createQueue = [name, opts]; },
    work: async (name: string, fn: (jobs: unknown[]) => Promise<void>) => { calls.work = [name]; handler = fn; },
    send: async (name: string, data: unknown, opts: unknown) => { calls.send = [name, data, opts]; },
  } as unknown as PgBoss;
  return { boss, calls, runHandler: (data: unknown) => handler!([{ data }]) };
}

test("registerRecapGenerate creates the recap.generate queue with a singleton policy and 2 retries", async () => {
  const { boss, calls } = fakeBoss();
  const recap = new RecapStore({} as never, "/data", {} as never, { minImages: 1, captionCoverageMin: 0 });
  await registerRecapGenerate(boss, recap);

  assert.deepEqual(calls.createQueue, ["recap.generate", { policy: "singleton", retryLimit: 2 }]);
  assert.deepEqual(calls.work, ["recap.generate"]);
});

test("enqueueRecapGenerate sends the job keyed by session id", async () => {
  const { boss, calls } = fakeBoss();
  await enqueueRecapGenerate(boss, { campaignId: "c1", sessionId: "s1" });

  assert.equal(calls.send?.[0], "recap.generate");
  assert.deepEqual(calls.send?.[1], { campaignId: "c1", sessionId: "s1" });
  assert.deepEqual(calls.send?.[2], { singletonKey: "session:s1" });
});

test("RecapStore.trigger enqueues a job instead of running generateRecap in-process when constructed with an enqueue callback", async () => {
  let enqueued: [string, string] | undefined;
  const pool = {
    query: async () => ({ rows: [{ id: 1, language: "en", recap: null, campaign_language: "en" }] }),
  } as never;
  const recap = new RecapStore(pool, "/data", {} as never, { minImages: 0, captionCoverageMin: 0 }, async (c, s) => { enqueued = [c, s]; });

  const result = await recap.trigger("c1", "s1");

  assert.deepEqual(enqueued, ["c1", "s1"]);
  assert.equal(result.status, "PENDING");
});
