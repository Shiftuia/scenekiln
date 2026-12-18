import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { CampaignManager } from "../campaign/campaign-manager.js";
import { SessionManager } from "../session/session-manager.js";
import { testPool } from "../testing/test-db.js";
import { DiskObjectStore } from "../storage/disk-object-store.js";
import { sweepExpiredRecapAudio } from "./retention.js";

async function withReadyRecap(fn: (ctx: { base: string; pool: Awaited<ReturnType<typeof testPool>>; sessionDbId: number }) => Promise<void>) {
  const base = await mkdtemp(path.join(tmpdir(), "dnd-recap-retention-test-"));
  const pool = await testPool();
  let campaignId: string | undefined;
  try {
    const campaign = new CampaignManager(pool, base);
    ({ id: campaignId } = await campaign.createCampaign("Test Campaign"));
    const session = new SessionManager(pool, base, 10);
    await session.startNew(campaignId, 10);
    await session.flush();
    const audioKey = `${campaignId}/sessions/${session.sessionId}/recap/recap.mp3`;
    const objectStore = new DiskObjectStore(base);
    await objectStore.putObject(audioKey, Buffer.from("fake-mp3"), "audio/mpeg");

    const row = await pool.query<{ id: number }>(
      `SELECT id FROM game_sessions WHERE campaign_id = $1 AND slug = $2`,
      [campaignId, session.sessionId],
    );
    const sessionDbId = row.rows[0].id;
    await pool.query(
      `UPDATE game_sessions SET recap = $2::jsonb WHERE id = $1`,
      [sessionDbId, JSON.stringify({ status: "READY", audioPath: audioKey, audioMimeType: "audio/mpeg", generatedAt: "2000-01-01T00:00:00.000Z" })],
    );
    await fn({ base, pool, sessionDbId });
  } finally {
    // Tests share one Postgres test DB across the whole file (see test-db.ts) —
    // a leftover READY-with-audioPath row from an earlier test would otherwise
    // be picked up by a later test's sweep call and inflate its deleted count.
    if (campaignId) await pool.query(`DELETE FROM campaigns WHERE id = $1`, [campaignId]);
    await rm(base, { recursive: true, force: true });
  }
}

test("sweepExpiredRecapAudio deletes the audio object and clears audioPath once past retentionDays", async () => {
  await withReadyRecap(async ({ base, pool, sessionDbId }) => {
    const objectStore = new DiskObjectStore(base);
    const deleted = await sweepExpiredRecapAudio(pool, objectStore, 30);
    assert.equal(deleted, 1);

    const res = await pool.query<{ recap: { audioPath?: string; error?: string; status?: string } }>(
      `SELECT recap FROM game_sessions WHERE id = $1`,
      [sessionDbId],
    );
    assert.equal(res.rows[0].recap.audioPath, undefined);
    assert.match(res.rows[0].recap.error ?? "", /retention policy/);
    assert.equal(res.rows[0].recap.status, "READY"); // status untouched — only the audio blob is gone
  });
});

test("sweepExpiredRecapAudio with retentionDays=0 is a no-op (keep forever)", async () => {
  await withReadyRecap(async ({ base, pool, sessionDbId }) => {
    const objectStore = new DiskObjectStore(base);
    const deleted = await sweepExpiredRecapAudio(pool, objectStore, 0);
    assert.equal(deleted, 0);
    const res = await pool.query<{ recap: { audioPath?: string } }>(`SELECT recap FROM game_sessions WHERE id = $1`, [sessionDbId]);
    assert.ok(res.rows[0].recap.audioPath);
  });
});

test("sweepExpiredRecapAudio leaves a recap younger than retentionDays untouched", async () => {
  await withReadyRecap(async ({ base, pool, sessionDbId }) => {
    await pool.query(
      `UPDATE game_sessions SET recap = recap || jsonb_build_object('generatedAt', now()::text) WHERE id = $1`,
      [sessionDbId],
    );
    const objectStore = new DiskObjectStore(base);
    const deleted = await sweepExpiredRecapAudio(pool, objectStore, 30);
    assert.equal(deleted, 0);
    const res = await pool.query<{ recap: { audioPath?: string } }>(`SELECT recap FROM game_sessions WHERE id = $1`, [sessionDbId]);
    assert.ok(res.rows[0].recap.audioPath);
  });
});

test("sweepExpiredRecapAudio deletes per-segment audio clips and strips audioKey while keeping segment text", async () => {
  const base = await mkdtemp(path.join(tmpdir(), "dnd-recap-retention-test-"));
  const pool = await testPool();
  let campaignId: string | undefined;
  try {
    const campaign = new CampaignManager(pool, base);
    ({ id: campaignId } = await campaign.createCampaign("Test Campaign"));
    const session = new SessionManager(pool, base, 10);
    await session.startNew(campaignId, 10);
    await session.flush();
    const objectStore = new DiskObjectStore(base);
    const audioKey = `${campaignId}/sessions/${session.sessionId}/recap/segments/c1.mp3`;
    await objectStore.putObject(audioKey, Buffer.from("fake-mp3"), "audio/mpeg");

    const row = await pool.query<{ id: number }>(`SELECT id FROM game_sessions WHERE campaign_id = $1 AND slug = $2`, [campaignId, session.sessionId]);
    const sessionDbId = row.rows[0].id;
    await pool.query(
      `UPDATE game_sessions SET recap = $2::jsonb WHERE id = $1`,
      [sessionDbId, JSON.stringify({
        status: "READY",
        segments: [{ chunkId: "c1", text: "The hero entered the cave.", imagePath: "/x/c1.png", audioKey, durationMs: 3000 }],
        generatedAt: "2000-01-01T00:00:00.000Z",
      })],
    );

    const deleted = await sweepExpiredRecapAudio(pool, objectStore, 30);
    assert.equal(deleted, 1);
    const res = await pool.query<{ recap: { segments: { audioKey?: string; text: string }[]; status: string; error?: string } }>(
      `SELECT recap FROM game_sessions WHERE id = $1`,
      [sessionDbId],
    );
    assert.equal(res.rows[0].recap.segments[0].audioKey, undefined);
    assert.equal(res.rows[0].recap.segments[0].text, "The hero entered the cave.", "segment text is never touched by audio retention");
    assert.match(res.rows[0].recap.error ?? "", /retention policy/);
    assert.equal(res.rows[0].recap.status, "READY");
  } finally {
    if (campaignId) await pool.query(`DELETE FROM campaigns WHERE id = $1`, [campaignId]);
    await rm(base, { recursive: true, force: true });
  }
});
