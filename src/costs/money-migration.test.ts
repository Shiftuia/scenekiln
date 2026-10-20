import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { testPool } from "../testing/test-db.js";
import { saveStageResult, findStageResult } from "../pipelines/core/results.js";

test("0051 backfills decimal, zero and null costs idempotently across all three tables", async () => {
  const pool = await testPool();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const [table, column, kind] of [
      ["generation_costs", "provider_cost_usd", "numeric"],
      ["images", "cost_usd", "numeric"],
      ["stage_results", "cost_usd", "double precision"],
    ]) {
      await client.query(`CREATE TEMP TABLE ${table} (${column} ${kind}) ON COMMIT DROP`);
      await client.query(`INSERT INTO ${table} (${column}) VALUES (NULL), (0), (0.04)`);
    }
    const migration = await readFile(new URL("../../migrations/0051_money_micros.sql", import.meta.url), "utf8");
    await client.query(migration);
    await client.query(migration);
    for (const [table, column] of [["generation_costs", "provider_cost_micros"], ["images", "cost_micros"], ["stage_results", "cost_micros"]]) {
      const rows = await client.query(`SELECT ${column}, pg_typeof(${column})::text AS type FROM ${table}`);
      assert.deepEqual(rows.rows.map((r) => r[column]), [null, "0", "40000"]);
      assert.ok(rows.rows.every((r) => r.type === "bigint"));
    }
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
});

test("stage_results writes BIGINT micros and replays from micros, never from deprecated DOUBLE", async () => {
  const pool = await testPool();
  const key = { campaignId: randomUUID(), pipeline: "test", stage: "money", stageVersion: "1", inputHash: "money-fixture" };
  try {
    await saveStageResult(pool, { ...key, output: { ok: true }, model: "m", costUsd: 0.000123, durationMs: 1, status: "ok", error: null });
    const result = await pool.query<{ cost_micros: string; cost_usd: number }>(
      "SELECT cost_micros, cost_usd FROM stage_results WHERE campaign_id = $1", [key.campaignId],
    );
    assert.equal(result.rows[0]?.cost_micros, "123");
    await pool.query("UPDATE stage_results SET cost_usd = 900 WHERE campaign_id = $1", [key.campaignId]);
    assert.equal((await findStageResult(pool, key))?.costUsd, 0.000123);
  } finally {
    await pool.query("DELETE FROM stage_results WHERE campaign_id = $1", [key.campaignId]);
  }
});
