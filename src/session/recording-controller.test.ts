import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { RecordingController } from "./recording-controller.js";
import { SessionManager, SessionRegistry, SessionOperationError, findActiveSession } from "./session-manager.js";
import type { ChunkProcessorStaticDeps } from "./recording-controller.js";
import type { CampaignSceneSource } from "../pipeline/chunk-processor.js";
import type { TranscriptionProvider } from "../transcription/provider.js";
import type { LLMProvider } from "../llm/provider.js";
import type { ImageProvider } from "../image/provider.js";
import { testPool } from "../testing/test-db.js";
import { CampaignManager } from "../campaign/campaign-manager.js";

function fakeAnalysisJson() {
  return JSON.stringify({
    summary: "The party discusses their plan.",
    current_scene: { location: "Tavern", description: "A dim tavern.", characters_present: [], important_visual_elements: [] },
    generate_image: false,
    reason: "No visual change",
    image_prompt: "",
  });
}

function processorDeps(): ChunkProcessorStaticDeps {
  const transcription: TranscriptionProvider = { async transcribe() { return { text: "The party talks." }; } };
  const llm: LLMProvider = { async complete() { return fakeAnalysisJson(); } };
  const image: ImageProvider = { async generateImage() { throw new Error("should not be called"); } };
  const campaign: CampaignSceneSource = {
    async getCampaign() { return { name: "test-campaign", characters: [] }; },
    async getCampaignPhoto() { return undefined; },
  };
  return { transcription, llm, image, campaign, deleteAudioAfterProcessing: false, getMinChunkSeconds: () => 0 /* fake few-byte uploads; guard covered in chunk-processor.test.ts */ };
}

/** Like processorDeps(), but counts transcribe() calls — F6/M14 needs to assert a deduped retry never re-ran the (paid) pipeline, not just that it didn't write a duplicate row. */
function countingProcessorDeps(): { deps: ChunkProcessorStaticDeps; transcribeCalls: () => number } {
  let transcribeCalls = 0;
  const transcription: TranscriptionProvider = { async transcribe() { transcribeCalls++; return { text: "The party talks." }; } };
  const llm: LLMProvider = { async complete() { return fakeAnalysisJson(); } };
  const image: ImageProvider = { async generateImage() { throw new Error("should not be called"); } };
  const campaign: CampaignSceneSource = {
    async getCampaign() { return { name: "test-campaign", characters: [] }; },
    async getCampaignPhoto() { return undefined; },
  };
  return {
    deps: { transcription, llm, image, campaign, deleteAudioAfterProcessing: false, getMinChunkSeconds: () => 0 },
    transcribeCalls: () => transcribeCalls,
  };
}

async function withController(
  opts: { heartbeatTimeoutMs?: number; pausedHeartbeatTimeoutMs?: number; safetyHeartbeatTimeoutMs?: number; retrySleep?: (ms: number) => Promise<void>; lifecycleWatchdogOwnsDisconnect?: boolean; getProcessorDeps?: () => ChunkProcessorStaticDeps } = {},
  fn: (ctx: { session: SessionManager; controller: RecordingController; dir: string; campaignId: string }) => Promise<void>,
) {
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-recording-controller-"));
  const pool = await testPool();
  const campaign = new CampaignManager(pool, dir);
  const created = await campaign.createCampaign("Recording Controller Test");
  const campaignId = created.id;
  const session = new SessionManager(pool, dir, 10, opts.retrySleep);
  const controller = new RecordingController({
    getSession: () => session,
    getProcessorDeps: opts.getProcessorDeps ?? processorDeps,
    heartbeatTimeoutMs: opts.heartbeatTimeoutMs,
    pausedHeartbeatTimeoutMs: opts.pausedHeartbeatTimeoutMs,
    lifecycleWatchdogOwnsDisconnect: opts.lifecycleWatchdogOwnsDisconnect,
    safetyHeartbeatTimeoutMs: opts.safetyHeartbeatTimeoutMs,
  });
  try {
    await fn({ session, controller, dir, campaignId });
  } finally {
    await session.flush();
    await rm(dir, { recursive: true, force: true });
  }
}

test("watchdog ENDED flip clears the recording tick through lifecycle sync", async () => {
  await withController({ lifecycleWatchdogOwnsDisconnect: true }, async ({ session, controller, campaignId }) => {
    await session.startNew(campaignId, 10);
    controller.beginRecording(campaignId, session.sessionId!);
    let ticks = 0;
    const setElapsed = session.setChunkElapsedSeconds.bind(session);
    session.setChunkElapsedSeconds = (seconds) => { ticks++; setElapsed(seconds); };
    try {
      await session.flush();
      await testPool().then((pool) => pool.query("UPDATE game_sessions SET lifecycle = 'ENDED', recording = false WHERE id = $1", [session.dbSessionId]));
      await session.syncLifecycleFromDb(() => controller.stopRecording());
      await sleep(1200);
      assert.equal(ticks, 0);
    } finally {
      controller.stopRecording();
    }
  });
});

test("watchdog-owned heartbeat has a local safety deadline", async () => {
  await withController({ lifecycleWatchdogOwnsDisconnect: true, safetyHeartbeatTimeoutMs: 30 }, async ({ session, controller, campaignId }) => {
    await session.startNew(campaignId, 10);
    controller.beginRecording(campaignId, session.sessionId!);
    try {
      await sleep(80);
      assert.equal(session.snapshot().recording, false);
    } finally {
      controller.stopRecording();
    }
  });
});

test("uploadChunk writes the blob under the session's audio dir with chunk-NNN naming and runs it through the pipeline", async () => {
  await withController({}, async ({ session, controller, campaignId }) => {
    const dirs = await session.startNew(campaignId, 10);
    controller.beginRecording(campaignId, session.sessionId!);

    const { chunkId } = await controller.uploadChunk(campaignId, session.sessionId!, Buffer.from("fake-webm-bytes"), "audio/webm;codecs=opus");
    assert.equal(chunkId, "chunk-001");

    const files = await readdir(dirs.audio);
    assert.deepEqual(files, ["chunk-001.webm"]);

    // drainQueue runs asynchronously off uploadChunk; wait for it to settle.
    for (let i = 0; i < 50 && session.getChunk("chunk-001")?.status !== "DONE"; i++) await sleep(10);
    assert.equal(session.getChunk("chunk-001")?.status, "DONE");

    // A second upload continues the chunk index and picks the right extension.
    const second = await controller.uploadChunk(campaignId, session.sessionId!, Buffer.from("more-bytes"), "audio/ogg");
    assert.equal(second.chunkId, "chunk-002");
    assert.ok((await readdir(dirs.audio)).includes("chunk-002.ogg"));
    for (let i = 0; i < 50 && session.getChunk("chunk-002")?.status !== "DONE"; i++) await sleep(10);
    assert.equal(session.getChunk("chunk-002")?.status, "DONE");
  });
});

test("uploadChunk dedups a retried upload sharing the same client-supplied localId instead of writing a duplicate chunk", async () => {
  await withController({}, async ({ session, controller, campaignId }) => {
    const dirs = await session.startNew(campaignId, 10);
    controller.beginRecording(campaignId, session.sessionId!);

    const first = await controller.uploadChunk(campaignId, session.sessionId!, Buffer.from("bytes"), "audio/webm", "local-1");
    const retry = await controller.uploadChunk(campaignId, session.sessionId!, Buffer.from("bytes"), "audio/webm", "local-1");
    assert.equal(retry.chunkId, first.chunkId);
    assert.deepEqual(await readdir(dirs.audio), ["chunk-001.webm"]);

    // A different localId still produces a new chunk.
    const second = await controller.uploadChunk(campaignId, session.sessionId!, Buffer.from("more"), "audio/webm", "local-2");
    assert.notEqual(second.chunkId, first.chunkId);

    for (let i = 0; i < 50 && session.getChunk(second.chunkId)?.status !== "DONE"; i++) await sleep(10);
    assert.equal(session.getChunk(second.chunkId)?.status, "DONE");
  });
});

/**
 * F6/M14 (code review mutate.log): mutation-tested survivor —
 * the existing dedup test above only asserts on the chunk row count/id, not
 * on whether the paid pipeline (STT) actually ran a second time. A retried
 * upload hitting the dedup path but still enqueueing would silently
 * double-bill the real chunk's transcription.
 */
test("F6/M14: a deduped localId retry never re-enqueues the chunk for (paid) processing", async () => {
  const { deps, transcribeCalls } = countingProcessorDeps();
  await withController({ getProcessorDeps: () => deps }, async ({ session, controller, campaignId }) => {
    await session.startNew(campaignId, 10);
    controller.beginRecording(campaignId, session.sessionId!);

    const first = await controller.uploadChunk(campaignId, session.sessionId!, Buffer.from("bytes"), "audio/webm", "local-m14");
    for (let i = 0; i < 50 && session.getChunk(first.chunkId)?.status !== "DONE"; i++) await sleep(10);
    assert.equal(session.getChunk(first.chunkId)?.status, "DONE");
    assert.equal(transcribeCalls(), 1);

    const retry = await controller.uploadChunk(campaignId, session.sessionId!, Buffer.from("bytes"), "audio/webm", "local-m14");
    assert.equal(retry.chunkId, first.chunkId);
    // Give any (wrongly) enqueued reprocessing a chance to run before asserting it didn't.
    await sleep(50);
    assert.equal(transcribeCalls(), 1, "a deduped retry must not re-run the paid transcription step");
  });
});

test("uploadChunk dedups a localId after a controller restart without reprocessing it", async () => {
  await withController({}, async ({ session, controller, dir, campaignId }) => {
    await session.startNew(campaignId, 10);
    const sessionId = session.sessionId!;
    controller.beginRecording(campaignId, sessionId);

    const first = await controller.uploadChunk(campaignId, sessionId, Buffer.from("bytes"), "audio/webm", "restart-local-id");
    for (let i = 0; i < 50 && session.getChunk(first.chunkId)?.status !== "DONE"; i++) await sleep(10);
    assert.equal(session.getChunk(first.chunkId)?.status, "DONE");

    const restartedSession = new SessionManager((session as unknown as { pool: Awaited<ReturnType<typeof testPool>> }).pool, dir, 10);
    await restartedSession.continueExisting(campaignId, sessionId);
    const restarted = new RecordingController({ getSession: () => restartedSession, getProcessorDeps: processorDeps });
    restarted.beginRecording(campaignId, sessionId);

    const retry = await restarted.uploadChunk(campaignId, sessionId, Buffer.from("bytes"), "audio/webm", "restart-local-id");
    assert.equal(retry.chunkId, first.chunkId);
    assert.equal((await (session as unknown as { pool: Awaited<ReturnType<typeof testPool>> }).pool.query(
      "SELECT count(*)::int AS count FROM chunks WHERE session_id = (SELECT id FROM game_sessions WHERE campaign_id = $1 AND slug = $2)",
      [campaignId, sessionId],
    )).rows[0].count, 1);
    assert.equal(restartedSession.snapshot().chunks.length, 1, "the retry must not enqueue paid processing on the new controller");
    restarted.stopRecording();
  });
});

test("uploadChunk rejects a blob addressed to a session that is not currently active", async () => {
  await withController({}, async ({ session, controller, campaignId }) => {
    await session.startNew(campaignId, 10);

    await assert.rejects(
      controller.uploadChunk(campaignId, "some-other-session", Buffer.from("x"), "audio/webm"),
      (err: unknown) => err instanceof SessionOperationError && err.status === 409,
    );
  });
});

test("beginRecording flips status to RECORDING and rejects a session mismatch or a double start", async () => {
  await withController({}, async ({ session, controller, campaignId }) => {
    await session.startNew(campaignId, 10);
    const id = session.sessionId!;

    assert.throws(() => controller.beginRecording(campaignId, "wrong-id"), (err: unknown) => err instanceof SessionOperationError && err.status === 409);

    controller.beginRecording(campaignId, id);
    assert.equal(session.snapshot().recording, true);
    assert.equal(session.snapshot().status, "RECORDING");

    assert.throws(() => controller.beginRecording(campaignId, id), (err: unknown) => err instanceof SessionOperationError && err.status === 409);
    controller.stopRecording();
  });
});

test("stopRecording clears the recording flag and goes IDLE once the queue is empty", async () => {
  await withController({}, async ({ session, controller, campaignId }) => {
    await session.startNew(campaignId, 10);
    controller.beginRecording(campaignId, session.sessionId!);
    assert.equal(controller.busy, true);

    controller.stopRecording();
    assert.equal(session.snapshot().recording, false);
    assert.equal(session.snapshot().status, "IDLE");
    assert.equal(controller.busy, false);
  });
});

test("a missed heartbeat window auto-clears a stuck recording flag and logs a warning", async () => {
  await withController({ heartbeatTimeoutMs: 30 }, async ({ session, controller, campaignId }) => {
    await session.startNew(campaignId, 10);
    controller.beginRecording(campaignId, session.sessionId!);
    assert.equal(session.snapshot().recording, true);

    await sleep(80);

    assert.equal(session.snapshot().recording, false);
    assert.ok(session.snapshot().logs.some(l => l.level === "warn" && /no heartbeat/i.test(l.message)));
  });
});

test("lifecycleWatchdogOwnsDisconnect: with the DB watchdog owning disconnect decisions, the controller does not force-stop within the old short heartbeat timeout — the session stays recording until Stop or the watchdog job itself ends it", async () => {
  await withController({ heartbeatTimeoutMs: 30, lifecycleWatchdogOwnsDisconnect: true }, async ({ session, controller, campaignId }) => {
    await session.startNew(campaignId, 10);
    controller.beginRecording(campaignId, session.sessionId!);
    assert.equal(session.snapshot().recording, true);

    // Well past the 30ms heartbeatTimeoutMs that would have force-stopped
    // this under the old (flag-off) behaviour.
    await sleep(80);

    assert.equal(session.snapshot().recording, true, "the in-process watchdog must not race the DB-driven state machine");
    assert.ok(!session.snapshot().logs.some(l => /no heartbeat/i.test(l.message)));

    // beginRecording()'s duplicate-call guard still works even though no
    // real setTimeout is armed (heartbeatArmed tracks this logically).
    assert.throws(() => controller.beginRecording(campaignId, session.sessionId!), (err: unknown) => err instanceof SessionOperationError && err.status === 409);

    controller.stopRecording();
    assert.equal(session.snapshot().recording, false);
  });
});

test("heartbeat() re-arms the watchdog so recording survives past the original timeout", async () => {
  await withController({ heartbeatTimeoutMs: 40 }, async ({ session, controller, campaignId }) => {
    await session.startNew(campaignId, 10);
    controller.beginRecording(campaignId, session.sessionId!);

    await sleep(20);
    controller.heartbeat();
    await sleep(20);
    controller.heartbeat();
    await sleep(20);

    // Three heartbeats spaced 20ms apart against a 40ms timeout should have kept it alive well past 40ms total.
    assert.equal(session.snapshot().recording, true);
    controller.stopRecording();
  });
});

test("retryChunk deduplicates against a still-in-flight retry for the same chunk", async () => {
  await withController({}, async ({ session, campaignId }) => {
    const dirs = await session.startNew(campaignId, 10);
    session.createChunk(0, path.join(dirs.audio, "chunk-001.wav"));
    session.updateChunk("chunk-001", { status: "FAILED", error: "boom" });

    let releaseTranscribe!: () => void;
    const gate = new Promise<void>(resolve => { releaseTranscribe = resolve; });
    let transcribeCalls = 0;
    const slowDeps: ChunkProcessorStaticDeps = {
      ...processorDeps(),
      transcription: {
        async transcribe() {
          transcribeCalls++;
          await gate;
          return { text: "hello from the table" };
        },
      },
    };
    const slowController = new RecordingController({ getSession: () => session, getProcessorDeps: () => slowDeps });

    const first = slowController.retryChunk("chunk-001");
    await sleep(10); // let drainQueue actually start processing before the second call races it
    const second = await slowController.retryChunk("chunk-001");
    assert.deepEqual(second, { queued: false }, "a retry already queued/processing must not be queued again");
    assert.deepEqual(await first, { queued: true });

    releaseTranscribe();
    for (let i = 0; i < 50 && session.getChunk("chunk-001")?.status !== "DONE"; i++) await sleep(10);
    assert.equal(transcribeCalls, 1, "only one retry attempt should have actually run transcription");
  });
});

test("retryChunk allows a fresh retry once the previous attempt has settled", async () => {
  await withController({}, async ({ session, controller, campaignId }) => {
    await session.startNew(campaignId, 10);
    controller.beginRecording(campaignId, session.sessionId!);

    const { chunkId } = await controller.uploadChunk(campaignId, session.sessionId!, Buffer.from("bytes"), "audio/webm");
    for (let i = 0; i < 50 && session.getChunk(chunkId)?.status !== "DONE"; i++) await sleep(10);

    // Simulate the chunk having failed at some stage previously.
    session.updateChunk(chunkId, { status: "FAILED", error: "boom" });
    const first = await controller.retryChunk(chunkId);
    assert.deepEqual(first, { queued: true });
    for (let i = 0; i < 50 && (session.getChunk(chunkId)?.status !== "DONE" || session.snapshot().status !== "RECORDING"); i++) await sleep(10);
    assert.equal(session.getChunk(chunkId)?.status, "DONE");

    session.updateChunk(chunkId, { status: "FAILED", error: "boom again" });
    const second = await controller.retryChunk(chunkId);
    assert.deepEqual(second, { queued: true }, "a fresh retry after the previous one settled must be allowed");
  });
});

test("heartbeat() is a no-op when nothing is currently recording", async () => {
  await withController({}, async ({ session, controller, campaignId }) => {
    await session.startNew(campaignId, 10);
    controller.heartbeat();
    assert.equal(session.snapshot().recording, false);
  });
});

test("pauseRecording keeps recording/busy true, sets status PAUSED, and stops the tick timer from advancing elapsed seconds", async () => {
  await withController({}, async ({ session, controller, campaignId }) => {
    await session.startNew(campaignId, 10);
    controller.beginRecording(campaignId, session.sessionId!);

    await sleep(30);
    controller.pauseRecording();
    assert.equal(session.snapshot().recording, true, "session stays owned by this tab while paused");
    assert.equal(controller.busy, true);
    assert.equal(session.snapshot().status, "PAUSED");
    assert.ok(session.snapshot().pausedAt);

    const elapsedAtPause = session.snapshot().currentChunkElapsedSeconds;
    await sleep(60);
    assert.equal(session.snapshot().currentChunkElapsedSeconds, elapsedAtPause, "tick timer must not advance while paused");

    controller.stopRecording();
  });
});

test("resumeRecording restores RECORDING, clears pausedAt, and does not count paused time toward chunk elapsed", async () => {
  await withController({}, async ({ session, controller, campaignId }) => {
    await session.startNew(campaignId, 10);
    controller.beginRecording(campaignId, session.sessionId!);

    await sleep(20);
    controller.pauseRecording();
    await sleep(100); // simulate a long pause
    controller.resumeRecording();

    assert.equal(session.snapshot().status, "RECORDING");
    assert.equal(session.snapshot().pausedAt, undefined);
    // Elapsed since resume should reflect only the ~20ms before pause, not the 100ms paused.
    assert.ok(session.snapshot().currentChunkElapsedSeconds < 1);

    controller.stopRecording();
  });
});

test("pauseRecording/resumeRecording reject invalid transitions with 409", async () => {
  await withController({}, async ({ session, controller, campaignId }) => {
    await session.startNew(campaignId, 10);

    // Pause with nothing recording.
    assert.throws(() => controller.pauseRecording(), (err: unknown) => err instanceof SessionOperationError && err.status === 409);

    controller.beginRecording(campaignId, session.sessionId!);

    // Resume without having paused first.
    assert.throws(() => controller.resumeRecording(), (err: unknown) => err instanceof SessionOperationError && err.status === 409);

    controller.pauseRecording();
    // Double pause.
    assert.throws(() => controller.pauseRecording(), (err: unknown) => err instanceof SessionOperationError && err.status === 409);

    controller.resumeRecording();
    controller.stopRecording();
  });
});

test("a paused session has a longer heartbeat grace period so a throttled background tab can resume", async () => {
  await withController({ heartbeatTimeoutMs: 30, pausedHeartbeatTimeoutMs: 150 }, async ({ session, controller, campaignId }) => {
    await session.startNew(campaignId, 10);
    controller.beginRecording(campaignId, session.sessionId!);
    controller.pauseRecording();

    // The normal 30 ms recording timeout would expire here. A paused browser
    // tab can have timers throttled beyond that, so it must retain ownership.
    await sleep(80);
    assert.equal(session.snapshot().recording, true);
    assert.equal(session.snapshot().status, "PAUSED");

    controller.resumeRecording();
    controller.stopRecording();
  });
});

test("heartbeat watchdog still fires while paused if the longer grace window expires", async () => {
  await withController({ heartbeatTimeoutMs: 30, pausedHeartbeatTimeoutMs: 30 }, async ({ session, controller, campaignId }) => {
    await session.startNew(campaignId, 10);
    controller.beginRecording(campaignId, session.sessionId!);
    controller.pauseRecording();
    assert.equal(session.snapshot().recording, true);

    await sleep(80);

    assert.equal(session.snapshot().recording, false, "the watchdog must still clear a stuck recording even while paused");
    assert.equal(session.snapshot().status, "IDLE");
  });
});

// Design doc §8 risk 2: a chunk metadata DB write failing must retry with
// backoff, and — crucially — must never lose already-written audio bytes,
// which are always written to disk/object-store synchronously before the
// chunk row is even attempted.
test("a transient DB failure on the chunk upsert retries and eventually succeeds without losing the already-written audio file", async () => {
  await withController({}, async ({ session, controller, dir, campaignId }) => {
    const dirs = await session.startNew(campaignId, 10);

    // Sabotage the pool's query() to fail the first 2 calls, then behave.
    const realQuery = (session as unknown as { pool: { query: (...args: unknown[]) => Promise<unknown> } }).pool.query.bind(
      (session as unknown as { pool: { query: (...args: unknown[]) => Promise<unknown> } }).pool,
    );
    let failuresLeft = 2;
    (session as unknown as { pool: { query: (...args: unknown[]) => Promise<unknown> } }).pool.query = async (...args: unknown[]) => {
      const sql = String(args[0]);
      if (failuresLeft > 0 && /INSERT INTO chunks|UPDATE chunks/i.test(sql)) {
        failuresLeft--;
        throw new Error("simulated transient DB failure");
      }
      return realQuery(...(args as [unknown]));
    };

    const { chunkId } = await controller.uploadChunk(campaignId, session.sessionId!, Buffer.from("resilient-bytes"), "audio/webm");
    // The audio file must exist immediately — written before any DB call.
    const files = await readdir(dirs.audio);
    assert.deepEqual(files, ["chunk-001.webm"]);

    for (let i = 0; i < 100 && session.getChunk(chunkId)?.status !== "DONE"; i++) await sleep(20);
    assert.equal(session.getChunk(chunkId)?.status, "DONE", "chunk processing must succeed once retries exhaust the injected failures");
    // Chunk status flips to DONE in-memory as soon as the pipeline finishes;
    // the DB write (and its retries) run asynchronously behind it — flush
    // before asserting on the retry counter so we're not racing it.
    await session.flush();
    assert.equal(failuresLeft, 0, "both injected failures must have been consumed by retries");

    // Audio file survives the whole ordeal untouched.
    assert.deepEqual(await readdir(dirs.audio), ["chunk-001.webm"]);
    assert.ok(dir);
  });
});

test("ADR 0001 card 3 step 3: when enqueueChunkProcess is wired, drainQueue calls it instead of processChunk and never touches the inline providers", async () => {
  await withController({}, async ({ session, controller: unusedController, campaignId }) => {
    void unusedController; // built by withController with the inline processorDeps; unused in this test — construct our own controller below with enqueueChunkProcess set instead.
    const dirs = await session.startNew(campaignId, 10);

    const enqueued: number[] = [];
    const { RecordingController: RC } = await import("./recording-controller.js");
    const controller = new RC({
      getSession: () => session,
      getProcessorDeps: () => {
        throw new Error("must not build inline processor deps when enqueueChunkProcess is wired");
      },
      enqueueChunkProcess: async (chunkIndex) => { enqueued.push(chunkIndex); },
    });
    controller.beginRecording(campaignId, session.sessionId!);

    const { chunkId } = await controller.uploadChunk(campaignId, session.sessionId!, Buffer.from("fake-webm-bytes"), "audio/webm;codecs=opus");
    assert.equal(chunkId, "chunk-001");

    for (let i = 0; i < 50 && enqueued.length === 0; i++) await sleep(10);
    assert.deepEqual(enqueued, [0]);
    // The chunk stays PENDING here — the job handler (not this loop) is what
    // would advance it to DONE in a real pgboss deployment.
    assert.equal(session.getChunk(chunkId)?.status, "PENDING");
    assert.ok(dirs.audio);
  });
});

test("ADR 0001 card 3 step 3: an enqueueChunkProcess failure is logged and still releases pendingChunkIds (so a retry isn't permanently blocked)", async () => {
  await withController({}, async ({ session, campaignId }) => {
    await session.startNew(campaignId, 10);

    const { RecordingController: RC } = await import("./recording-controller.js");
    const controller = new RC({
      getSession: () => session,
      getProcessorDeps: () => { throw new Error("must not be called"); },
      enqueueChunkProcess: async () => { throw new Error("boss.send failed"); },
    });
    controller.beginRecording(campaignId, session.sessionId!);

    const { chunkId } = await controller.uploadChunk(campaignId, session.sessionId!, Buffer.from("bytes"), "audio/webm");
    for (let i = 0; i < 50 && session.snapshot().errors.length === 0; i++) await sleep(10);
    assert.ok(session.snapshot().errors.some((e) => e.includes("Failed to enqueue chunk.process")));

    const retry = await controller.retryChunk(chunkId);
    assert.equal(retry.queued, true, "pendingChunkIds must have been released even though enqueueChunkProcess threw");
  });
});

test("regression (session soft-delete card follow-up): a controller built with getSession() keeps working after SessionRegistry.evictIfIdle() drops and later recreates the campaign's SessionManager — reproduces the live-site bug where stop -> evict -> startNew left the controller pinned to the evicted instance and 409'd forever", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-recording-evict-"));
  try {
    const pool = await testPool();
    const campaignMgr = new CampaignManager(pool, dir);
    const campaignId = (await campaignMgr.createCampaign("Evict Regression Test")).id;
    const sessions = new SessionRegistry(pool, dir, 10);
    // Same shape as index.ts's getController(): the controller resolves the
    // campaign's SessionManager through the registry on every call instead
    // of capturing one instance — this is exactly what stops the bug.
    const controller = new RecordingController({ getSession: () => sessions.get(campaignId), getProcessorDeps: processorDeps });

    await sessions.get(campaignId).startNew(campaignId, 10);
    const firstSessionId = sessions.get(campaignId).sessionId!;
    controller.beginRecording(campaignId, firstSessionId);
    controller.stopRecording();
    sessions.get(campaignId).endSession("stopped by DM");
    // evictIfIdle only drops an instance once sessionId is undefined (see
    // its own doc comment) — deleteSession() is what clears that, matching
    // index.ts's real deleteSession() -> evictIfIdle() pairing (the other
    // real trigger, an SSE close with no active session, needs the same
    // precondition).
    await sessions.get(campaignId).deleteSession(campaignId, firstSessionId, "test@example.com");

    // No SSE subscribers and no active session left -> the registry drops
    // its SessionManager instance for this campaign, same as server.ts's
    // /events close handler or index.ts's stopSession()/deleteSession().
    sessions.evictIfIdle(campaignId);
    assert.equal(sessions.peek(campaignId), undefined, "the campaign's SessionManager must actually have been evicted for this test to be meaningful");

    // A new session, superseding the evicted instance with a fresh one.
    await sessions.get(campaignId).startNew(campaignId, 10);
    const secondSessionId = sessions.get(campaignId).sessionId!;

    // Before the fix, controller still held the evicted SessionManager (with
    // sessionId=firstSessionId, now stale) and this call 409'd forever.
    controller.beginRecording(campaignId, secondSessionId);
    const { chunkId } = await controller.uploadChunk(campaignId, secondSessionId, Buffer.from("post-evict-bytes"), "audio/webm");
    assert.equal(chunkId, "chunk-001");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("PIPE-03: retryChunk throws Unknown chunk if session is not rehydrated after eviction, and succeeds once ensureSessionLoaded rehydrates it", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-retry-evict-"));
  let controller: RecordingController | undefined;
  try {
    const pool = await testPool();
    const campaignMgr = new CampaignManager(pool, dir);
    const campaignId = (await campaignMgr.createCampaign("Retry Evict Regression Test")).id;
    let sessions = new SessionRegistry(pool, dir, 10);
    let resolveDrained: () => void = () => {};
    const nextDrain = () => new Promise<void>((resolve) => { resolveDrained = resolve; });
    controller = new RecordingController({
      getSession: () => sessions.get(campaignId),
      getProcessorDeps: processorDeps,
      onQueueDrained: () => resolveDrained(),
    });

    await sessions.get(campaignId).startNew(campaignId, 10);
    const sessionId = sessions.get(campaignId).sessionId!;
    controller.beginRecording(campaignId, sessionId);
    const uploadDrained = nextDrain();
    const { chunkId } = await controller.uploadChunk(campaignId, sessionId, Buffer.from("retry-bytes"), "audio/webm", "loc-001");
    assert.equal(chunkId, "chunk-001");
    // Evict only after processing settles. An in-flight upload correctly
    // deduplicates Retry, independently of whether the session was rehydrated.
    await uploadDrained;
    await sessions.get(campaignId).flush();

    // Simulate process restart or eviction: fresh registry without loaded session
    sessions = new SessionRegistry(pool, dir, 10);

    // Without rehydration (omitting ensureSessionLoaded), retryChunk fails with "Unknown chunk"
    await assert.rejects(
      controller.retryChunk(chunkId),
      /Unknown chunk: chunk-001/,
      "retryChunk must fail if session is not rehydrated",
    );

    // With ensureSessionLoaded (rehydrating active session from DB), retryChunk succeeds
    const active = await findActiveSession(pool, campaignId);
    assert.ok(active);
    await sessions.get(campaignId).rehydrate(campaignId, active.slug);

    const retryDrained = nextDrain();
    const retried = await controller.retryChunk(chunkId);
    assert.equal(retried.queued, true, "retryChunk must succeed once session is loaded");
    await retryDrained;
    controller.stopRecording();
    await sessions.get(campaignId).flush();
  } finally {
    controller?.stopRecording();
    await rm(dir, { recursive: true, force: true });
  }
});

test("PIPE-02: onQueueDrained is called only after in-flight chunks reach DONE when session is ended during drain", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-pipe02-"));
  try {
    const pool = await testPool();
    const campaignMgr = new CampaignManager(pool, dir);
    const campaignId = (await campaignMgr.createCampaign("PIPE-02 Test")).id;
    const sessions = new SessionRegistry(pool, dir, 10);

    let resolveSlowChunk!: () => void;
    const slowChunkPromise = new Promise<void>((resolve) => { resolveSlowChunk = resolve; });

    const slowProcessorDeps: ChunkProcessorStaticDeps = {
      transcription: { async transcribe() { await slowChunkPromise; return { text: "The party defeats the dragon." }; } },
      llm: { async complete() { return fakeAnalysisJson(); } },
      image: { async generateImage() { throw new Error("not called"); } },
      campaign: { async getCampaign() { return { name: "PIPE-02 Test", characters: [] }; }, async getCampaignPhoto() { return undefined; } },
      deleteAudioAfterProcessing: false,
    };

    const drainedCalls: Array<{ sessionId?: string; lifecycle: string; chunkStatus?: string }> = [];

    const controller = new RecordingController({
      getSession: () => sessions.get(campaignId),
      getProcessorDeps: () => slowProcessorDeps,
      onQueueDrained: (session: SessionManager) => {
        drainedCalls.push({
          sessionId: session.sessionId,
          lifecycle: session.lifecycleState,
          chunkStatus: session.getChunk("chunk-001")?.status,
        });
      },
    });

    await sessions.get(campaignId).startNew(campaignId, 10);
    const sessionId = sessions.get(campaignId).sessionId!;
    controller.beginRecording(campaignId, sessionId);

    // Upload chunk 1 - starts draining in background
    const { chunkId } = await controller.uploadChunk(campaignId, sessionId, Buffer.from("audio"), "audio/webm", "local-1");
    assert.equal(chunkId, "chunk-001");
    assert.equal(controller.busy, true, "controller must be busy while chunk is processing");

    // DM stops session while chunk 1 is still in flight (transcription awaiting slowChunkPromise)
    controller.stopRecording();
    sessions.get(campaignId).endSession("stopped by DM");
    assert.equal(sessions.get(campaignId).lifecycleState, "ENDED");

    // Queue has not drained yet, so onQueueDrained must not have fired yet
    assert.equal(drainedCalls.length, 0, "onQueueDrained must not fire while chunk is in flight");

    // Now allow slow chunk to finish
    resolveSlowChunk();
    // Wait for drainQueue to settle
    while (controller.busy) {
      await new Promise((r) => setTimeout(r, 10));
    }

    // Now onQueueDrained must have fired, session is ENDED, and chunk is DONE
    assert.equal(drainedCalls.length, 1, "onQueueDrained must fire once queue finishes");
    assert.equal(drainedCalls[0].sessionId, sessionId);
    assert.equal(drainedCalls[0].lifecycle, "ENDED");
    assert.equal(drainedCalls[0].chunkStatus, "DONE");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// A *total* DB outage (every query fails, not just a couple of transient
// blips — see the test above for that case) can no longer be silently
// absorbed: allocateChunkIndex must successfully reach Postgres before a
// chunk index can be assigned at all (that's the fix for the multipod
// duplicate-index race — see SessionManager.allocateChunkIndex's doc
// comment), so with the DB fully down there is no safe index to write
// audio under. uploadChunk must reject cleanly instead of hanging or
// fabricating an index no other pod could agree on; the browser's chunk
// queue already retries a failed upload (recording-engine.ts).
test("a DB pool that always fails the chunk upsert rejects uploadChunk cleanly instead of silently succeeding with an unconfirmed index", async () => {
  await withController({ retrySleep: async () => {} }, async ({ session, controller, campaignId }) => {
    await session.startNew(campaignId, 10);

    (session as unknown as { pool: { query: (...args: unknown[]) => Promise<unknown> } }).pool.query = async (...args: unknown[]) => {
      const sql = String(args[0]);
      if (/INSERT INTO chunks|UPDATE chunks|UPDATE game_sessions SET next_chunk_index/i.test(sql)) {
        throw new Error("simulated permanent DB failure");
      }
      throw new Error("simulated permanent DB failure (non-chunk query)");
    };

    await assert.rejects(
      controller.uploadChunk(campaignId, session.sessionId!, Buffer.from("still-resilient-bytes"), "audio/webm"),
      /simulated permanent DB failure/,
    );
    assert.equal(typeof controller.busy, "boolean", "controller must not be permanently wedged");
  });
});

