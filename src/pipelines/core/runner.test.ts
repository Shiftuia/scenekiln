import { test } from "node:test";
import assert from "node:assert/strict";
import { runStage } from "./runner.js";
import type { Stage } from "./stage.js";
import type { StageContext } from "./context.js";

/** Minimal in-memory stand-in for pg.Pool — only the query shapes results.ts/cost-recorder.ts actually issue. */
function fakePool() {
  const rows: Record<string, unknown>[] = [];
  return {
    calls: [] as string[],
    async query(sql: string, params: unknown[] = []) {
      this.calls.push(sql.trim().slice(0, 30));
      if (sql.includes("SELECT output")) {
        const [campaignId, pipeline, stage, stageVersion, inputHash] = params;
        const match = rows
          .filter(
            (r) =>
              r.campaign_id === campaignId && r.pipeline === pipeline && r.stage === stage && r.stage_version === stageVersion && r.input_hash === inputHash && r.status === "ok",
          )
          .sort((a, b) => (b.created_at as Date).getTime() - (a.created_at as Date).getTime())[0];
        return { rows: match ? [{ output: match.output, model: match.model, cost_micros: match.cost_micros, duration_ms: match.duration_ms, created_at: match.created_at }] : [] };
      }
      if (sql.includes("INSERT INTO stage_results")) {
        const [campaign_id, session_id, chunk_index, pipeline, stage, stage_version, input_hash, output, model, cost_usd, cost_micros, duration_ms, status, error] = params;
        rows.push({ campaign_id, session_id, chunk_index, pipeline, stage, stage_version, input_hash, output: output ? JSON.parse(output as string) : null, model, cost_usd, cost_micros: cost_micros === null ? null : String(cost_micros), duration_ms, status, error, created_at: new Date() });
        return { rows: [] };
      }
      if (sql.includes("INSERT INTO generation_costs")) {
        return { rows: [{ id: "1" }] };
      }
      throw new Error(`unexpected query: ${sql}`);
    },
  };
}

function fakeCtx(): StageContext {
  return {
    llm: { complete: async () => "" },
    resolveModel: () => undefined,
    logger: () => {},
    now: () => new Date(2026, 0, 1),
  };
}

test("runStage replays a saved successful result instead of re-running the stage", async () => {
  const pool = fakePool();
  let runs = 0;
  const stage: Stage<{ n: number }, { doubled: number }> = {
    pipeline: "test",
    id: "double",
    version: "1",
    async run(input) {
      runs++;
      return { output: { doubled: input.n * 2 } };
    },
  };

  const scope = { campaignId: "camp1" };
  const r1 = await runStage(stage, { n: 5 }, scope, fakeCtx(), { pool: pool as never });
  assert.equal(r1.output.doubled, 10);
  assert.equal(r1.replayed, false);
  assert.equal(runs, 1);

  const r2 = await runStage(stage, { n: 5 }, scope, fakeCtx(), { pool: pool as never });
  assert.equal(r2.output.doubled, 10);
  assert.equal(r2.replayed, true);
  assert.equal(runs, 1, "stage.run must not be called again on replay");
});

test("runStage forceRerun bypasses the saved result and re-runs the stage", async () => {
  const pool = fakePool();
  let runs = 0;
  const stage: Stage<{ n: number }, { doubled: number }> = {
    pipeline: "test",
    id: "double",
    version: "1",
    async run(input) {
      runs++;
      return { output: { doubled: input.n * 2 } };
    },
  };
  const scope = { campaignId: "camp1" };
  await runStage(stage, { n: 5 }, scope, fakeCtx(), { pool: pool as never });
  const r2 = await runStage(stage, { n: 5 }, scope, fakeCtx(), { pool: pool as never, forceRerun: true });
  assert.equal(r2.replayed, false);
  assert.equal(runs, 2);
});

test("a different stage_version does not replay a result saved under the old version", async () => {
  const pool = fakePool();
  let runs = 0;
  const makeStage = (version: string): Stage<{ n: number }, { doubled: number }> => ({
    pipeline: "test",
    id: "double",
    version,
    async run(input) {
      runs++;
      return { output: { doubled: input.n * 2 } };
    },
  });
  const scope = { campaignId: "camp1" };
  await runStage(makeStage("1"), { n: 5 }, scope, fakeCtx(), { pool: pool as never });
  const r2 = await runStage(makeStage("2"), { n: 5 }, scope, fakeCtx(), { pool: pool as never });
  assert.equal(r2.replayed, false);
  assert.equal(runs, 2);
});

test("a failed run is recorded with status=error and is never replayed", async () => {
  const pool = fakePool();
  const stage: Stage<{ n: number }, { doubled: number }> = {
    pipeline: "test",
    id: "fails",
    version: "1",
    async run() {
      throw new Error("boom");
    },
  };
  const scope = { campaignId: "camp1" };
  await assert.rejects(() => runStage(stage, { n: 5 }, scope, fakeCtx(), { pool: pool as never }), /boom/);

  let secondRuns = 0;
  const stage2: Stage<{ n: number }, { doubled: number }> = {
    ...stage,
    async run(input) {
      secondRuns++;
      return { output: { doubled: input.n * 2 } };
    },
  };
  const r2 = await runStage(stage2, { n: 5 }, scope, fakeCtx(), { pool: pool as never });
  assert.equal(r2.replayed, false, "an error row must never be replayed as a success");
  assert.equal(secondRuns, 1);
});

test("runStage awaits the generation_costs insert before returning, so a caller that pool.end()s right after does not race a dropped write", async () => {
  const pool = fakePool();
  const stage: Stage<{ n: number }, { doubled: number }> = {
    pipeline: "test",
    id: "double",
    version: "1",
    async run(input) {
      return { output: { doubled: input.n * 2 }, model: "some-model", costUsd: 0.001 };
    },
  };
  const scope = { campaignId: "camp1" };
  const r = await runStage(stage, { n: 5 }, scope, fakeCtx(), { pool: pool as never, costCallType: "story", forceRecordCost: true });
  assert.ok(pool.calls.some((c) => c.startsWith("INSERT INTO generat")), "generation_costs insert must have completed before runStage resolved");
  assert.equal(r.generationCostId, 1, "generationCostId must match the returned id from recordGenerationCost");
});
