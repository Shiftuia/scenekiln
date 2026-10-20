import assert from "node:assert/strict";
import { test } from "node:test";
import type { PgBoss } from "pg-boss";
import { registerSessionWatchdog, runSessionWatchdog } from "./session-watchdog-job.js";

function fakeBoss() {
  const calls: { createQueue?: [string, unknown]; work?: [string]; schedule?: [string, string] } = {};
  const boss = {
    createQueue: async (name: string, options: unknown) => { calls.createQueue = [name, options]; },
    work: async (name: string) => { calls.work = [name]; },
    schedule: async (name: string, cron: string) => { calls.schedule = [name, cron]; },
  } as unknown as PgBoss;
  return { boss, calls };
}

test("registerSessionWatchdog installs the singleton minute cron", async () => {
  const { boss, calls } = fakeBoss();
  await registerSessionWatchdog(boss, { pool: {} as never, enqueueFacts: async () => {} });

  assert.deepEqual(calls.createQueue, ["session.watchdog", { policy: "singleton" }]);
  assert.deepEqual(calls.work, ["session.watchdog"]);
  assert.deepEqual(calls.schedule, ["session.watchdog", "* * * * *"]);
});

test("watchdog marks stale heartbeats disconnected and queues facts once for ended sessions", async () => {
  const queries: [string, unknown[] | undefined][] = [];
  const responses = [
    { rowCount: 1, rows: [] },
    { rowCount: 0, rows: [] },
    { rowCount: 1, rows: [{ id: 1, campaign_id: "campaign-1", slug: "session-1", current_scene: null, last_summary: null }] },
    { rowCount: 0, rows: [] },
    { rowCount: 1, rows: [{ campaign_id: "campaign-1", slug: "session-1" }] },
  ];
  const pool = {
    query: async (sql: string, params?: unknown[]) => {
      queries.push([sql, params]);
      return responses.shift()!;
    },
  } as never;
  const queued: unknown[] = [];

  await runSessionWatchdog({ pool, enqueueFacts: async (session) => { queued.push(session); } });

  assert.match(queries[0][0], /lifecycle = 'DISCONNECTED'/);
  assert.deepEqual(queries[0][1], [20]);
  assert.match(queries[1][0], /last_heartbeat_at > disconnected_at/);
  assert.match(queries[2][0], /disconnect_timeout/);
  assert.deepEqual(queries[2][1], [10, 2, 43_200]);
  assert.match(queries[3][0], /SELECT analysis FROM chunks/);
  assert.match(queries[4][0], /fact_extraction_status IS NULL/);
  assert.deepEqual(queued, [{ campaignId: "campaign-1", sessionId: "session-1" }]);
});

test("watchdog does not enqueue facts when another worker already claimed the session", async () => {
  const responses = [
    { rowCount: 0, rows: [] },
    { rowCount: 0, rows: [] },
    { rowCount: 1, rows: [{ id: 1, campaign_id: "campaign-1", slug: "session-1", current_scene: null, last_summary: null }] },
    { rowCount: 0, rows: [] },
    { rowCount: 0, rows: [] },
  ];
  const pool = { query: async () => responses.shift()! } as never;
  let queued = 0;

  await runSessionWatchdog({ pool, enqueueFacts: async () => { queued++; } });

  assert.equal(queued, 0);
});
