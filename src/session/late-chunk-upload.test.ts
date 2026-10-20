import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { testPool } from "../testing/test-db.js";
import { CampaignManager } from "../campaign/campaign-manager.js";
import { SessionManager, SessionOperationError } from "./session-manager.js";
import { handleLateChunkUpload } from "./late-chunk-upload.js";

test("PIPE-04: late chunk upload rejects with 503 when session lock is held, and processes chunk to DONE on retry", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-late-chunk-lock-"));
  const pool = await testPool();
  try {
    const campaignMgr = new CampaignManager(pool, dir);
    const campaignId = (await campaignMgr.createCampaign("Late Chunk Lock Test")).id;

    const session = new SessionManager(pool, dir, 10);
    await session.startNew(campaignId, 10);
    const oldSessionId = session.sessionId!;
    const oldSessionDbId = session.dbSessionId!;
    session.endSession("stopped by DM");
    await session.flush();

    // Dedicated client holds the session advisory lock (namespace 84210)
    const lockClient = await pool.connect();
    let lockAcquired = false;
    try {
      const lockRes = await lockClient.query<{ locked: boolean }>(
        "SELECT pg_try_advisory_lock(84210, $1) AS locked",
        [oldSessionDbId],
      );
      assert.equal(lockRes.rows[0]?.locked, true, "must acquire advisory lock");
      lockAcquired = true;

      const deps = {
        pool,
        campaignsDir: dir,
        objectStore: undefined,
        boss: undefined,
        role: "all" as const,
        chunkProcessPortable: false,
        getProcessorDeps: () => ({
          transcription: { async transcribe() { return { text: "late chunk audio" }; } },
          llm: { async complete() { return JSON.stringify({ summary: "s", current_scene: { location: "L", description: "D", characters_present: [], important_visual_elements: [] }, generate_image: false, reason: "r", image_prompt: "" }); } },
          image: { async generateImage() { throw new Error("not called"); } },
          campaign: { async getCampaign() { return { name: "c", characters: [] }; }, async getCampaignPhoto() { return undefined; } },
          deleteAudioAfterProcessing: false,
          getMinChunkSeconds: () => 0,
        }),
      };

      const audioBuffer = Buffer.from("audio-bytes");

      // While lock is held, late chunk upload MUST NOT silently succeed and leave chunk unanalyzed.
      // It must throw 503 so client retry queue holds it.
      await assert.rejects(
        handleLateChunkUpload(deps, campaignId, oldSessionId, 15, audioBuffer, "audio/webm", "local-1"),
        (err: unknown) => {
          assert.ok(err instanceof SessionOperationError);
          assert.equal(err.status, 503);
          return true;
        },
        "must reject with 503 on lock contention instead of dropping chunk",
      );

      // Verify chunk was not processed to DONE yet
      const pendingRow = await pool.query<{ status: string }>(
        "SELECT status FROM chunks WHERE session_id = $1 AND local_id = $2",
        [oldSessionDbId, "local-1"],
      );
      assert.equal(pendingRow.rows[0]?.status, "PENDING");

      // Release lock
      await lockClient.query("SELECT pg_advisory_unlock(84210, $1)", [oldSessionDbId]);
      lockAcquired = false;

      // On retry after lock is released, chunk must be processed to DONE
      const result = await handleLateChunkUpload(deps, campaignId, oldSessionId, 15, audioBuffer, "audio/webm", "local-1");
      assert.equal(result.sessionId, oldSessionId);

      const doneRow = await pool.query<{ status: string }>(
        "SELECT status FROM chunks WHERE session_id = $1 AND local_id = $2",
        [oldSessionDbId, "local-1"],
      );
      assert.equal(doneRow.rows[0]?.status, "DONE", "chunk must be processed to DONE on retry");
    } finally {
      if (lockAcquired) {
        await lockClient.query("SELECT pg_advisory_unlock(84210, $1)", [oldSessionDbId]).catch(() => undefined);
      }
      lockClient.release();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
