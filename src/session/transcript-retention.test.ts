import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { CampaignManager } from "../campaign/campaign-manager.js";
import { SessionManager } from "./session-manager.js";
import { testPool } from "../testing/test-db.js";
import { DiskObjectStore } from "../storage/disk-object-store.js";
import { sweepExpiredTranscripts } from "./transcript-retention.js";

async function withChunkTranscript(fn: (ctx: { base: string; pool: Awaited<ReturnType<typeof testPool>>; chunkDbId: number; transcriptKey: string }) => Promise<void>) {
  const base = await mkdtemp(path.join(tmpdir(), "dnd-transcript-retention-test-"));
  const pool = await testPool();
  let campaignId: string | undefined;
  try {
    const campaign = new CampaignManager(pool, base);
    ({ id: campaignId } = await campaign.createCampaign("Test Campaign"));
    const session = new SessionManager(pool, base, 10);
    await session.startNew(campaignId, 10);
    const transcriptKey = `${campaignId}/sessions/${session.sessionId}/transcripts/chunk-000.txt`;
    const objectStore = new DiskObjectStore(base);
    await objectStore.putObject(transcriptKey, Buffer.from("some transcript text"), "text/plain");

    const chunk = session.createChunk(0, "unused-audio-path");
    session.updateChunk(chunk.id, { transcriptPath: transcriptKey, status: "DONE" });
    await session.flush();

    const row = await pool.query<{ id: number }>(
      `SELECT c.id FROM chunks c JOIN game_sessions s ON s.id = c.session_id WHERE s.campaign_id = $1 AND s.slug = $2 AND c.index = 0`,
      [campaignId, session.sessionId],
    );
    const chunkDbId = row.rows[0].id;
    await pool.query(`UPDATE chunks SET transcript_key = $2, completed_at = now() WHERE id = $1`, [chunkDbId, transcriptKey]);
    await fn({ base, pool, chunkDbId, transcriptKey });
  } finally {
    if (campaignId) await pool.query(`DELETE FROM campaigns WHERE id = $1`, [campaignId]);
    await rm(base, { recursive: true, force: true });
  }
}

test("sweepExpiredTranscripts clears transcript_key once past retentionDays", async () => {
  await withChunkTranscript(async ({ base, pool, chunkDbId }) => {
    await pool.query(`UPDATE chunks SET completed_at = now() - interval '400 days' WHERE id = $1`, [chunkDbId]);
    const objectStore = new DiskObjectStore(base);
    const deleted = await sweepExpiredTranscripts(pool, objectStore, 365);
    assert.equal(deleted, 1);

    const res = await pool.query<{ transcript_key: string | null }>(`SELECT transcript_key FROM chunks WHERE id = $1`, [chunkDbId]);
    assert.equal(res.rows[0].transcript_key, null);
  });
});

test("sweepExpiredTranscripts with retentionDays=0 is a no-op (keep forever)", async () => {
  await withChunkTranscript(async ({ base, pool, chunkDbId }) => {
    const objectStore = new DiskObjectStore(base);
    const deleted = await sweepExpiredTranscripts(pool, objectStore, 0);
    assert.equal(deleted, 0);
    const res = await pool.query<{ transcript_key: string | null }>(`SELECT transcript_key FROM chunks WHERE id = $1`, [chunkDbId]);
    assert.ok(res.rows[0].transcript_key);
  });
});

test("sweepExpiredTranscripts leaves a chunk younger than retentionDays untouched", async () => {
  await withChunkTranscript(async ({ base, pool, chunkDbId }) => {
    const objectStore = new DiskObjectStore(base);
    const deleted = await sweepExpiredTranscripts(pool, objectStore, 365);
    assert.equal(deleted, 0);
    const res = await pool.query<{ transcript_key: string | null }>(`SELECT transcript_key FROM chunks WHERE id = $1`, [chunkDbId]);
    assert.ok(res.rows[0].transcript_key);
  });
});
