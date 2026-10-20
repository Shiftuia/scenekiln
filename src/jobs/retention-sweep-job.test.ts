import { test } from "node:test";
import assert from "node:assert/strict";
import { registerRetentionSweep, sweepExpiredSessionTrash } from "./retention-sweep-job.js";
import type { PgBoss } from "pg-boss";

/**
 * pg-boss itself already tests its own singleton/cron/work machinery — these
 * tests only cover this module's wiring: the right queue name, singleton
 * policy, cron schedule, and that the registered handler actually calls
 * through to both sweeps with the retention days configured, without a live
 * Postgres/pg-boss connection (the two sweeps are exercised end-to-end
 * against a real DB in recap/retention.test.ts and
 * session/transcript-retention.test.ts already).
 */
function fakeBoss() {
  const calls: { createQueue?: [string, unknown]; work?: [string]; schedule?: [string, string]; send?: [string, unknown] } = {};
  let handler: (() => Promise<void>) | undefined;
  const boss = {
    createQueue: async (name: string, opts: unknown) => { calls.createQueue = [name, opts]; },
    work: async (name: string, fn: () => Promise<void>) => { calls.work = [name]; handler = fn; },
    schedule: async (name: string, cron: string) => { calls.schedule = [name, cron]; },
    send: async (name: string, data: unknown) => { calls.send = [name, data]; },
  } as unknown as PgBoss;
  return { boss, calls, runHandler: () => handler!() };
}

function fakeBilling(): { billing: { sweepHangingReserves: (m: number) => Promise<number> }; calls: number[] } {
  const calls: number[] = [];
  return { billing: { sweepHangingReserves: async (m: number) => { calls.push(m); return 0; } }, calls };
}

test("registerRetentionSweep creates the retention.sweep queue with a singleton policy and a 3am daily cron", async () => {
  const { boss, calls } = fakeBoss();
  const { billing } = fakeBilling();
  await registerRetentionSweep(boss, {
    pool: { query: async () => ({ rows: [], rowCount: 0 }) } as never,
    objectStore: {} as never,
    graph: {} as never,
    campaignsDir: "/tmp",
    recapAudioRetentionDays: 0,
    transcriptRetentionDays: 0,
    billing: billing as never,
  });

  assert.deepEqual(calls.createQueue, ["retention.sweep", { policy: "singleton" }]);
  assert.deepEqual(calls.work, ["retention.sweep"]);
  assert.deepEqual(calls.schedule, ["retention.sweep", "0 3 * * *"]);
  assert.ok(calls.send, "registration must also send() one immediate run, matching the inline backend's boot+daily shape");
});

test("the registered handler calls both retentionDays sweeps only when positive, and always runs the session-trash sweep (not user-configurable, see SESSION_TRASH_RETENTION_DAYS) and the billing reserve sweep", async () => {
  const { boss, runHandler } = fakeBoss();
  const objectStore = { deleteObject: async () => undefined } as never;
  const graph = {} as never;

  // 0 = keep forever, same convention as the inline sweeps in config.ts — no
  // recap/transcript query should run, but the session-trash sweep still does.
  const zeroQueries: string[] = [];
  const zeroPool = { query: async (sql: string) => { zeroQueries.push(sql); return { rows: [], rowCount: 0 }; } } as never;
  const { billing: billing1, calls: billingCalls1 } = fakeBilling();
  await registerRetentionSweep(boss, { pool: zeroPool, objectStore, graph, campaignsDir: "/tmp", recapAudioRetentionDays: 0, transcriptRetentionDays: 0, billing: billing1 as never });
  await runHandler();
  assert.equal(zeroQueries.length, 2, "retentionDays=0 must skip recap/transcript queries but the session-trash sweep and the cap-reservation sweep still run");
  assert.match(zeroQueries[0], /game_sessions/);
  assert.match(zeroQueries[1], /spend_reservations/);
  assert.deepEqual(billingCalls1, [30], "the hanging-reserve sweep must always run, regardless of retentionDays");

  // Positive retention days: both configurable sweeps must actually query Postgres, plus the trash sweep.
  const queries: string[] = [];
  const positivePool = { query: async (sql: string) => { queries.push(sql); return { rows: [], rowCount: 0 }; } } as never;
  const { billing: billing2, calls: billingCalls2 } = fakeBilling();
  await registerRetentionSweep(boss, { pool: positivePool, objectStore, graph, campaignsDir: "/tmp", recapAudioRetentionDays: 30, transcriptRetentionDays: 365, billing: billing2 as never });
  await runHandler();
  assert.equal(queries.length, 4, "both configurable sweeps plus the session-trash sweep and the cap-reservation sweep must run");
  assert.match(queries[0], /game_sessions/);
  assert.match(queries[1], /chunks/);
  assert.match(queries[2], /game_sessions/);
  assert.match(queries[3], /spend_reservations/);
  assert.deepEqual(billingCalls2, [30]);
});

test("sweepExpiredSessionTrash finds sessions past retention days and calls purgeSessionPermanently", async () => {
  const queries: { sql: string; params?: unknown[] }[] = [];
  const client = {
    query: async (sql: string, params?: unknown[]) => {
      queries.push({ sql, params });
      if (sql.includes("SELECT id, recap FROM game_sessions")) {
        return { rows: [{ id: 1, recap: null }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    release: () => {},
  };
  const pool = {
    query: async (sql: string, params?: unknown[]) => {
      queries.push({ sql, params });
      if (sql.includes("SELECT campaign_id, slug FROM game_sessions")) {
        return { rows: [{ campaign_id: "c1", slug: "s1" }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    connect: async () => client,
  } as never;

  let purgedContributions = false;
  const purged = await sweepExpiredSessionTrash({
    pool,
    campaignsDir: "/tmp",
    graph: { purgeSessionContributions: async () => { purgedContributions = true; } } as never,
    objectStore: { deleteObject: async () => undefined } as never,
  });

  assert.equal(purged, 1);
  assert.equal(purgedContributions, true);
  assert.equal(queries.length > 0, true);
  assert.match(queries[0].sql, /SELECT campaign_id, slug FROM game_sessions/);
  assert.deepEqual(queries[0].params, [30]);
});
