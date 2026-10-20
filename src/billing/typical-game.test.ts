import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { testPool } from "../testing/test-db.js";
import { CampaignManager } from "../campaign/campaign-manager.js";
import { computeTypicalGameEstimate, MIN_SAMPLE_SESSIONS } from "./typical-game.js";
import { usdToMicros } from "../costs/money.js";

async function createEndedSession(
  pool: Awaited<ReturnType<typeof testPool>>,
  campaignId: string,
  opts: { testMode?: boolean; deleted?: boolean; recordedSeconds?: number } = {},
): Promise<number> {
  const slug = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const result = await pool.query<{ id: string }>(
    `INSERT INTO game_sessions (campaign_id, slug, chunk_duration_seconds, test_mode, lifecycle, recorded_seconds, deleted_at)
     VALUES ($1, $2, 600, $3, 'ENDED', $4, $5) RETURNING id`,
    [campaignId, slug, opts.testMode ?? false, opts.recordedSeconds ?? 3600, opts.deleted ? new Date() : null],
  );
  return Number(result.rows[0].id);
}

async function insertCost(pool: Awaited<ReturnType<typeof testPool>>, sessionId: number, callType: string, usd: number): Promise<void> {
  await pool.query(
    `INSERT INTO generation_costs (session_id, call_type, model, provider_cost_usd, provider_cost_micros, succeeded) VALUES ($1, $2, 'test-model', $3, $4, true)`,
    [sessionId, callType, usd, usdToMicros(usd)],
  );
}

test(`below MIN_SAMPLE_SESSIONS (${MIN_SAMPLE_SESSIONS}) completed sessions, the estimate falls back to the config default and is labelled "estimated" with sampleSize 0`, async () => {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-typical-game-"));
  const campaign = new CampaignManager(pool, dir);
  const { id: campaignId } = await campaign.createCampaign("Typical Game Low Sample");
  try {
    // Fewer than MIN_SAMPLE_SESSIONS real sessions.
    await createEndedSession(pool, campaignId);
    await createEndedSession(pool, campaignId);

    const result = await computeTypicalGameEstimate(pool, { providerCostUsd: 1.92 });
    assert.equal(result.source, "estimated");
    assert.equal(result.sampleSize, 0);
    assert.equal(result.providerCostMicros, 1_920_000);
    assert.equal(result.breakdown.length, 1, "a config-default estimate must not invent a per-feature breakdown");
  } finally {
    await pool.query("DELETE FROM game_sessions WHERE campaign_id = $1", [campaignId]);
    await rm(dir, { recursive: true, force: true });
  }
});

test("at/above MIN_SAMPLE_SESSIONS completed, non-test, non-deleted sessions, the estimate is measured from real generation_costs, grouped into the four named lines, and labelled accordingly", async () => {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-typical-game-"));
  const campaign = new CampaignManager(pool, dir);
  const { id: campaignId } = await campaign.createCampaign("Typical Game Measured");
  const sessionIds: number[] = [];
  try {
    for (let i = 0; i < MIN_SAMPLE_SESSIONS; i++) {
      const sessionId = await createEndedSession(pool, campaignId);
      sessionIds.push(sessionId);
      await insertCost(pool, sessionId, "stt", 0.1);
      await insertCost(pool, sessionId, "analyst", 0.05);
      await insertCost(pool, sessionId, "image", 1.0);
      await insertCost(pool, sessionId, "tts", 0.2);
    }

    const result = await computeTypicalGameEstimate(pool, { providerCostUsd: 1.92 });
    assert.equal(result.source, "measured");
    assert.equal(result.sampleSize, MIN_SAMPLE_SESSIONS);
    // Per-session average: (0.1 + 0.05 + 1.0 + 0.2) = 1.35 USD -> 1_350_000 micros.
    assert.equal(result.providerCostMicros, 1_350_000);

    const byLabel = new Map(result.breakdown.map((l) => [l.label, l.providerCostMicros]));
    assert.equal(byLabel.get("Transcription"), 100_000);
    assert.equal(byLabel.get("Scene analysis & graph"), 50_000);
    assert.equal(byLabel.get("Scene images"), 1_000_000);
    assert.equal(byLabel.get("Recap narration & voice"), 200_000);
  } finally {
    for (const id of sessionIds) await pool.query("DELETE FROM generation_costs WHERE session_id = $1", [id]);
    await pool.query("DELETE FROM game_sessions WHERE campaign_id = $1", [campaignId]);
    await rm(dir, { recursive: true, force: true });
  }
});

test("test-mode sessions, soft-deleted sessions, and sessions with zero recorded_seconds are excluded from both the sample count and the cost average", async () => {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-typical-game-"));
  const campaign = new CampaignManager(pool, dir);
  const { id: campaignId } = await campaign.createCampaign("Typical Game Exclusions");
  const sessionIds: number[] = [];
  try {
    for (let i = 0; i < MIN_SAMPLE_SESSIONS; i++) {
      const sessionId = await createEndedSession(pool, campaignId);
      sessionIds.push(sessionId);
      await insertCost(pool, sessionId, "image", 1.0);
    }
    // Excluded rows — each would blow up the average if wrongly counted.
    const testModeSession = await createEndedSession(pool, campaignId, { testMode: true });
    await insertCost(pool, testModeSession, "image", 999);
    const deletedSession = await createEndedSession(pool, campaignId, { deleted: true });
    await insertCost(pool, deletedSession, "image", 999);
    const zeroDurationSession = await createEndedSession(pool, campaignId, { recordedSeconds: 0 });
    await insertCost(pool, zeroDurationSession, "image", 999);
    sessionIds.push(testModeSession, deletedSession, zeroDurationSession);

    const result = await computeTypicalGameEstimate(pool, { providerCostUsd: 1.92 });
    assert.equal(result.sampleSize, MIN_SAMPLE_SESSIONS, "excluded sessions must not inflate the sample count");
    assert.equal(result.providerCostMicros, 1_000_000, "excluded sessions' 999 USD rows must not inflate the average");
  } finally {
    for (const id of sessionIds) await pool.query("DELETE FROM generation_costs WHERE session_id = $1", [id]);
    await pool.query("DELETE FROM game_sessions WHERE campaign_id = $1", [campaignId]);
    await rm(dir, { recursive: true, force: true });
  }
});

test("failed calls (succeeded=false) and unknown-cost calls (provider_cost_usd IS NULL) are excluded from the average, matching spend-guard's own unknown-is-not-free rule", async () => {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-typical-game-"));
  const campaign = new CampaignManager(pool, dir);
  const { id: campaignId } = await campaign.createCampaign("Typical Game Failed Calls");
  const sessionIds: number[] = [];
  try {
    for (let i = 0; i < MIN_SAMPLE_SESSIONS; i++) {
      const sessionId = await createEndedSession(pool, campaignId);
      sessionIds.push(sessionId);
      await insertCost(pool, sessionId, "image", 1.0);
      await pool.query(`INSERT INTO generation_costs (session_id, call_type, model, provider_cost_usd, succeeded) VALUES ($1, 'image', 'm', 50, false)`, [sessionId]);
      await pool.query(`INSERT INTO generation_costs (session_id, call_type, model, provider_cost_usd, succeeded) VALUES ($1, 'image', 'm', NULL, true)`, [sessionId]);
    }
    const result = await computeTypicalGameEstimate(pool, { providerCostUsd: 1.92 });
    assert.equal(result.providerCostMicros, 1_000_000, "failed and unknown-cost rows must not count toward the average");
  } finally {
    for (const id of sessionIds) await pool.query("DELETE FROM generation_costs WHERE session_id = $1", [id]);
    await pool.query("DELETE FROM game_sessions WHERE campaign_id = $1", [campaignId]);
    await rm(dir, { recursive: true, force: true });
  }
});
