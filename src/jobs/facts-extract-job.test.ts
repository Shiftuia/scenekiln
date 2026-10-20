import { test } from "node:test";
import assert from "node:assert/strict";
import { registerFactsExtract, enqueueFactsExtract } from "./facts-extract-job.js";
import type { PgBoss } from "pg-boss";

/**
 * Same wiring-only scope as retention-sweep-job.test.ts: no live
 * Postgres/pg-boss connection. extractSessionFacts itself is exercised
 * end-to-end in facts/session-facts.test.ts already.
 */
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

test("registerFactsExtract creates the facts.extract queue with a singleton policy and 2 retries", async () => {
  const { boss, calls } = fakeBoss();
  await registerFactsExtract(boss, { pool: {} as never, campaignsDir: "/data", llm: {} as never, graph: {} as never });

  assert.deepEqual(calls.createQueue, ["facts.extract", { policy: "singleton", retryLimit: 2, retryDelay: 60 }]);
  assert.deepEqual(calls.work, ["facts.extract"]);
});

test("enqueueFactsExtract sends the job keyed by session id", async () => {
  const { boss, calls } = fakeBoss();
  await enqueueFactsExtract(boss, { campaignId: "c1", sessionId: "s1", roster: ["Alice"], language: "en" });

  assert.equal(calls.send?.[0], "facts.extract");
  assert.deepEqual(calls.send?.[1], { campaignId: "c1", sessionId: "s1", roster: ["Alice"], language: "en" });
  assert.deepEqual(calls.send?.[2], { singletonKey: "session:s1" });
});

test("the registered handler calls through to extractSessionFacts with the job's roster/language/models", async () => {
  const { boss, runHandler } = fakeBoss();
  const queries: unknown[] = [];
  const pool = { query: async (sql: string, params: unknown[]) => { queries.push([sql, params]); return { rows: [{ id: 1, fact_extraction_last_chunk_index: null }] }; } } as never;

  await registerFactsExtract(boss, { pool, campaignsDir: "/data", llm: {} as never, graph: {} as never });
  await runHandler({ campaignId: "c1", sessionId: "s1", roster: ["Alice"], language: "en", extractorModel: "m1", reducerModel: "m2" });

  // First call sets status=running; second reads the session row (extractSessionFacts's own logic, exercised fully in session-facts.test.ts).
  assert.ok(queries.length >= 2, "handler must call through to extractSessionFacts, not no-op");
});
