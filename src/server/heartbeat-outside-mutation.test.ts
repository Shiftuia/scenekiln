/**
 * (audit T9, BE-04 + DB-01):
 *  - the recording heartbeat must NOT sit behind the mutation() queue: a
 *    slow chunk upload (or rollcall/verify) must not delay it past the
 *    watchdog's grace window, which would flip a live session to
 *    DISCONNECTED for no reason;
 *  - setHeartbeatAt must write only last_heartbeat_at/updated_at, so a
 *    heartbeat can't rewrite the whole row (and with it `logs`) every 5s.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { createServer, type ServerDeps } from "./server.js";
import { CampaignManager } from "../campaign/campaign-manager.js";
import { SessionManager, SessionRegistry } from "../session/session-manager.js";
import { testPool } from "../testing/test-db.js";

test("BE-04: heartbeat answers in well under 200ms while a slow chunk upload occupies the mutation queue", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-heartbeat-queue-"));
  const pool = await testPool();
  const campaignMgr = new CampaignManager(pool, dir);
  const CAMPAIGN = (await campaignMgr.createCampaign("Heartbeat queue test")).id;
  const session = new SessionManager(pool, dir, 10);
  const sessions = new SessionRegistry(pool, dir, 10);
  sessions.preload(CAMPAIGN, session);
  await session.startNew(CAMPAIGN, 10);
  const sessionId = session.sessionId!;

  let heartbeatCalls = 0;
  let slowHandlerStarted!: () => void;
  const slowStarted = new Promise<void>((resolve) => { slowHandlerStarted = resolve; });
  let releaseSlowHandler!: () => void;
  const slowHandlerRelease = new Promise<void>((resolve) => { releaseSlowHandler = resolve; });

  const deps: Partial<ServerDeps> = {
    sessions, campaignsDir: dir, publicDir: path.resolve("public"), pool,
    // Stands in for a chunk pipeline call (ffmpeg + STT + analysis) that
    // holds the mutation queue far longer than the heartbeat interval.
    // Bounded, not gated on the heartbeat's answer, so a serialized
    // heartbeat fails the latency assertion instead of hanging forever.
    uploadChunk: async () => {
      slowHandlerStarted();
      await Promise.race([slowHandlerRelease, sleep(2_000)]);
      return { chunkId: "chunk-001" };
    },
    recordingHeartbeat: async () => { heartbeatCalls++; },
  };
  const app = createServer(deps as ServerDeps);
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;

    const slowUpload = fetch(`${base}/api/campaigns/${CAMPAIGN}/sessions/${sessionId}/chunks`, {
      method: "POST",
      headers: { "Content-Type": "audio/webm" },
      body: Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from("fake-audio-bytes")]),
    });
    await slowStarted;

    const startedAt = Date.now();
    const res = await fetch(`${base}/api/campaigns/${CAMPAIGN}/session/recording/heartbeat`, { method: "POST" });
    const elapsed = Date.now() - startedAt;
    assert.equal(res.status, 200);
    assert.equal(heartbeatCalls, 1);
    assert.ok(elapsed < 200, `heartbeat took ${elapsed}ms while a slow mutation held the queue — it must not be serialized behind it`);

    releaseSlowHandler();
    assert.equal((await slowUpload).status, 202);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("DB-01: setHeartbeatAt writes only the heartbeat columns — it must not rewrite the row's logs", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-heartbeat-update-"));
  const pool = await testPool();
  const campaignMgr = new CampaignManager(pool, dir);
  const CAMPAIGN = (await campaignMgr.createCampaign("Heartbeat update test")).id;
  const session = new SessionManager(pool, dir, 10);
  try {
    await session.startNew(CAMPAIGN, 10);
    await session.flush();

    // A log line written straight to the row (as another replica's append,
    // or a log() this instance never loaded) must survive a heartbeat.
    const marker = [{ message: "written by another writer", level: "info", at: "2020-01-01T00:00:00.000Z" }];
    await pool.query("UPDATE game_sessions SET logs = $2::jsonb WHERE id = $1", [session.dbSessionId, JSON.stringify(marker)]);

    const at = new Date().toISOString();
    session.setHeartbeatAt(at);
    await session.flush();

    const row = await pool.query<{ logs: unknown[]; last_heartbeat_at: string | null }>(
      "SELECT logs, last_heartbeat_at FROM game_sessions WHERE id = $1",
      [session.dbSessionId],
    );
    assert.deepEqual(row.rows[0].logs, marker, "a heartbeat must not rewrite the row's logs");
    assert.equal(new Date(row.rows[0].last_heartbeat_at!).toISOString(), at, "the heartbeat timestamp must still be persisted");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});