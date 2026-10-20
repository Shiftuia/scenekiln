import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PgBoss } from "pg-boss";
import { registerChunkProcess, enqueueChunkProcess, shouldRegisterChunkProcessHandler, canEnqueueChunkProcess } from "./chunk-process-job.js";
import { testPool } from "../testing/test-db.js";
import { ensureTestMinio } from "../testing/testcontainers-setup.js";
import { S3ObjectStore } from "../storage/s3-object-store.js";
import { CampaignManager } from "../campaign/campaign-manager.js";
import { SessionManager } from "../session/session-manager.js";
import type { TranscriptionProvider } from "../transcription/provider.js";
import type { LLMProvider } from "../llm/provider.js";
import type { ImageProvider } from "../image/provider.js";
import type { CampaignSceneSource } from "../pipeline/chunk-processor.js";

function fakeBoss() {
  const calls: { createQueue?: [string, unknown]; work?: [string]; send?: [string, unknown, unknown][] } = { send: [] };
  let handler: ((jobs: unknown[]) => Promise<void>) | undefined;
  const jobs = new Map<string, { state: string }>();
  let nextId = 1;
  const boss = {
    createQueue: async (name: string, opts: unknown) => { calls.createQueue = [name, opts]; },
    work: async (name: string, fn: (jobs: unknown[]) => Promise<void>) => { calls.work = [name]; handler = fn; },
    send: async (name: string, data: unknown, opts: unknown) => {
      calls.send!.push([name, data, opts]);
      const id = String(nextId++);
      jobs.set(id, { state: "created" });
      return id;
    },
    getJobById: async (_name: string, id: string) => jobs.get(id) ? { ...jobs.get(id) } : null,
  } as unknown as PgBoss;
  return { boss, calls, jobs, runHandler: (data: unknown) => handler!([{ data }]) };
}

test("registerChunkProcess creates the chunk.process queue with a singleton policy, 3 retries and exponential backoff", async () => {
  const { boss, calls } = fakeBoss();
  await registerChunkProcess(boss, {
    pool: {} as never,
    campaignsDir: "/data",
    getProcessorDeps: () => ({}) as never,
  });

  assert.deepEqual(calls.createQueue, ["chunk.process", { policy: "singleton", retryLimit: 3, retryDelay: 30, retryBackoff: true, expireInSeconds: 600 }]);
  assert.deepEqual(calls.work, ["chunk.process"]);
});

/**
 * F6/M05 (code review mutate.log): mutation-tested survivor —
 * `shouldRegisterChunkProcessHandler` returning true for ROLE=web would let
 * a web pod register the chunk.process job handler, violating ADR §6 ("web
 * never runs job handlers"). No existing test called this predicate
 * directly for ROLE=web.
 */
test("F6/M05: shouldRegisterChunkProcessHandler never registers for ROLE=web, regardless of store portability", () => {
  assert.equal(shouldRegisterChunkProcessHandler("web", false), false);
  assert.equal(shouldRegisterChunkProcessHandler("web", true), false);
  assert.equal(shouldRegisterChunkProcessHandler("all", false), true);
  assert.equal(shouldRegisterChunkProcessHandler("all", true), true);
  assert.equal(shouldRegisterChunkProcessHandler("worker", false), false, "ROLE=worker only registers once the store is pod-portable");
  assert.equal(shouldRegisterChunkProcessHandler("worker", true), true);
});

test("F6/M05: canEnqueueChunkProcess lets ROLE=web enqueue (it never runs the handler itself) once the store is pod-portable", () => {
  assert.equal(canEnqueueChunkProcess("web", false), false);
  assert.equal(canEnqueueChunkProcess("web", true), true);
  assert.equal(canEnqueueChunkProcess("all", false), true);
  assert.equal(canEnqueueChunkProcess("worker", false), false);
  assert.equal(canEnqueueChunkProcess("worker", true), true);
});

test("enqueueChunkProcess sends the job keyed by session id and chunk index, then polls to completion", async () => {
  const { boss, calls, jobs } = fakeBoss();

  const done = enqueueChunkProcess(boss, { campaignId: "c1", sessionDbId: 42, chunkIndex: 3 }, 5);
  // Let the first send()+getJobById() round happen before flipping to completed.
  await new Promise((r) => setTimeout(r, 20));
  jobs.set("1", { state: "completed" });
  await done;

  assert.equal(calls.send![0][0], "chunk.process");
  assert.deepEqual(calls.send![0][1], { campaignId: "c1", sessionDbId: 42, chunkIndex: 3 });
  assert.deepEqual(calls.send![0][2], { singletonKey: "session:42:chunk:3" });
});

test("enqueueChunkProcess resolves without waiting when send() returns null (singleton collision with an already-queued job)", async () => {
  const boss = {
    createQueue: async () => undefined,
    work: async () => undefined,
    send: async () => null,
    getJobById: async () => { throw new Error("must not be called when send() returned null"); },
  } as unknown as PgBoss;

  await enqueueChunkProcess(boss, { campaignId: "c1", sessionDbId: 42, chunkIndex: 3 });
});

/**
 * Card 6 operational tests (real Postgres + MinIO via testcontainers,
 * STORAGE_DRIVER=s3 so ROLE=worker can legitimately run this handler on a
 * pod that never received the upload — see the module's top doc comment).
 * Paid providers (transcription/llm/image) are call-counting fakes, not
 * MockAgent-mocked HTTP: chunk-processor never makes an HTTP call directly,
 * it always goes through these injected interfaces, so a fake is the actual
 * seam already used everywhere else in this codebase (chunk-processor.test.ts,
 * recording-controller.test.ts).
 */
function countingProviders(overrides: { llmFailFirst?: boolean } = {}) {
  let transcribeCalls = 0;
  let llmCalls = 0;
  let imageCalls = 0;
  const transcription: TranscriptionProvider = {
    async transcribe() {
      transcribeCalls++;
      return { text: "The party discusses their plan in great detail, at length." };
    },
  };
  const llm: LLMProvider = {
    async complete() {
      llmCalls++;
      if (overrides.llmFailFirst && llmCalls === 1) throw new Error("simulated transient analyst failure");
      return JSON.stringify({
        summary: "The party discusses their plan.",
        current_scene: { location: "Tavern", description: "A dim tavern.", characters_present: [], important_visual_elements: [] },
        generate_image: false,
        reason: "No visual change",
        image_prompt: "",
      });
    },
  };
  const image: ImageProvider = {
    async generateImage() {
      imageCalls++;
      throw new Error("should not be called — generate_image is always false in these tests");
    },
  };
  const campaign: CampaignSceneSource = {
    async getCampaign() { return { name: "chunk-process-job test campaign", characters: [] }; },
    async getCampaignPhoto() { return undefined; },
  };
  return { transcription, llm, image, campaign, get transcribeCalls() { return transcribeCalls; }, get llmCalls() { return llmCalls; }, get imageCalls() { return imageCalls; } };
}

/** Real campaign/session/chunk wired to a real S3ObjectStore (MinIO) — audio bytes are read back through the object store, exactly as a ROLE=worker pod that never received the upload would. Creates chunk-001 (index 0) and flushes it to Postgres before handing control to `fn`, so a fresh `SessionManager.loadForProcessing()` call (as the real job handler does) sees it. */
async function withS3Session(fn: (ctx: {
  pool: Awaited<ReturnType<typeof testPool>>;
  objectStore: S3ObjectStore;
  campaignsDir: string;
  campaignId: string;
  session: SessionManager;
  dbSessionId: number;
}) => Promise<void>) {
  const [pool, minio] = await Promise.all([testPool(), ensureTestMinio()]);
  const objectStore = new S3ObjectStore({
    bucket: process.env.TEST_S3_BUCKET!,
    endpoint: process.env.TEST_S3_ENDPOINT,
    accessKeyId: process.env.TEST_S3_ACCESS_KEY_ID!,
    secretAccessKey: process.env.TEST_S3_SECRET_ACCESS_KEY!,
    forcePathStyle: true,
    region: "us-east-1",
  });
  void minio;
  const campaignsDir = await mkdtemp(path.join(tmpdir(), "dnd-chunk-job-s3-"));
  const campaign = new CampaignManager(pool, campaignsDir);
  const created = await campaign.createCampaign("Chunk Process Job S3 Test");
  const session = new SessionManager(pool, campaignsDir, 10);
  const dirs = await session.startNew(created.id, 10);
  const audioPath = path.join(dirs.audio, "chunk-001.wav");
  // A real-looking (non-silent) chunk so the pre-transcription guard passes without needing getMinChunkSeconds:0.
  await objectStore.putObject(path.relative(campaignsDir, audioPath).split(path.sep).join("/"), Buffer.alloc(64_000, 1), "audio/wav");
  session.createChunk(0, audioPath);
  await session.flush(); // chunk-001 must be visible in Postgres before loadForProcessing() (the real job handler's own DB read) can see it
  try {
    await fn({ pool, objectStore, campaignsDir, campaignId: created.id, session, dbSessionId: session.dbSessionId! });
  } finally {
    await session.flush();
    await rm(campaignsDir, { recursive: true, force: true });
  }
}

test("card 6, point 2: two ROLE=worker pods racing the same session — withSessionLock lets exactly one actually run the pipeline, the other backs off for pg-boss to retry", async () => {
  await withS3Session(async ({ pool, objectStore, campaignsDir, campaignId, session, dbSessionId }) => {
    const providers = countingProviders();
    const { boss: bossA, runHandler: runOnWorkerA } = fakeBoss();
    const { boss: bossB, runHandler: runOnWorkerB } = fakeBoss();

    const getProcessorDeps = () => ({
      transcription: providers.transcription,
      llm: providers.llm,
      image: providers.image,
      campaign: providers.campaign,
      deleteAudioAfterProcessing: false,
      objectStore,
      campaignsDir,
      pool,
    });

    // Two ROLE=worker pods, both registering the same handler shape against the same session (simulating a second pod racing to pick up work for this session's job).
    await registerChunkProcess(bossA, { pool, campaignsDir, getProcessorDeps });
    await registerChunkProcess(bossB, { pool, campaignsDir, getProcessorDeps });

    const jobData = { campaignId, sessionDbId: dbSessionId, chunkIndex: 0 };
    const [resultA, resultB] = await Promise.allSettled([runOnWorkerA(jobData), runOnWorkerB(jobData)]);

    const outcomes = [resultA, resultB];
    const succeeded = outcomes.filter((r) => r.status === "fulfilled");
    const backedOff = outcomes.filter((r) => r.status === "rejected");
    assert.equal(succeeded.length, 1, "exactly one of the two racing pods must actually run the pipeline");
    assert.equal(backedOff.length, 1, "the other must back off (throw) so pg-boss retries it instead of double-processing");
    assert.match((backedOff[0] as PromiseRejectedResult).reason.message, /is locked by another chunk\.process run/);
    assert.equal(providers.transcribeCalls, 1, "the pipeline's paid transcription step must run exactly once, not once per racing pod");

    // The handler ran against its own loadForProcessing() instance — refresh this test's session to see its persisted write.
    await session.refreshFromDb();
    const final = session.getChunk("chunk-001");
    assert.equal(final?.status, "DONE");
  });
});

test("card 6, point 3: a redelivered job (worker crash before ack) resumes from persisted state instead of re-running the already-completed transcription step", async () => {
  await withS3Session(async ({ pool, objectStore, campaignsDir, campaignId, session, dbSessionId }) => {
    const providers = countingProviders({ llmFailFirst: true });
    const { boss, runHandler } = fakeBoss();

    await registerChunkProcess(boss, {
      pool,
      campaignsDir,
      getProcessorDeps: () => ({
        transcription: providers.transcription,
        llm: providers.llm,
        image: providers.image,
        campaign: providers.campaign,
        deleteAudioAfterProcessing: false,
        objectStore,
        campaignsDir,
        pool,
      }),
    });

    const jobData = { campaignId, sessionDbId: dbSessionId, chunkIndex: 0 };

    // First delivery: transcription succeeds and persists; the analyst call
    // fails (simulating the worker crashing/erroring mid-chunk, after the
    // transcription step already committed) — processChunk swallows the
    // error internally and marks the chunk FAILED rather than throwing, so
    // this call resolves even though the chunk isn't done yet.
    await runHandler(jobData);
    await session.refreshFromDb();
    assert.equal(session.getChunk("chunk-001")?.status, "FAILED");
    assert.equal(providers.transcribeCalls, 1);
    assert.equal(providers.llmCalls, 1);

    // Second delivery of the *same* job (pg-boss redelivering to whichever
    // worker/retry picks it up next) must resume from the persisted
    // transcript instead of re-transcribing — this is the actual idempotency
    // guarantee behind pg-boss's retryLimit:3/retryBackoff on this queue.
    await runHandler(jobData);
    await session.refreshFromDb();

    assert.equal(providers.transcribeCalls, 1, "transcription must not be re-run on a redelivered job that already has a persisted transcript");
    assert.equal(providers.llmCalls, 2, "the analyst call is retried (it's the step that actually failed)");
    assert.equal(session.getChunk("chunk-001")?.status, "DONE");
  });
});

/**
 * F1 (code review repro.test.mts R1): the scratch SessionManager
 * loadForProcessing() builds reads a snapshot of game_sessions at job start
 * and never refreshes it. Before the fix, finishing the job's own
 * session.flush() blindly wrote that whole stale snapshot back — including
 * lifecycle/recording/ended_at — resurrecting a session the DM stopped on
 * the web pod while this job was still running the analyst call.
 */
test("F1: chunk.process worker's stale scratch SessionManager must not resurrect a session the DM stopped mid-chunk", async () => {
  await withS3Session(async ({ pool, objectStore, campaignsDir, campaignId, session, dbSessionId }) => {
    const { boss, runHandler } = fakeBoss();
    let stoppedMidRun = false;
    const providers = {
      transcription: { async transcribe() { return { text: "The party argues at length about the plan in the tavern." }; } } as TranscriptionProvider,
      llm: {
        async complete() {
          // Simulate the DM pressing Stop on the web pod's own live
          // SessionManager instance while this job's analyst call is in flight.
          session.setRecording(false);
          session.endSession("stopped by DM");
          await session.flush();
          const mid = await pool.query("SELECT lifecycle, ended_at FROM game_sessions WHERE id=$1", [dbSessionId]);
          stoppedMidRun = mid.rows[0].lifecycle === "ENDED";
          return JSON.stringify({
            summary: "s",
            current_scene: { location: "Tavern", description: "d", characters_present: [], important_visual_elements: [] },
            generate_image: false,
            reason: "r",
            image_prompt: "",
          });
        },
      } as LLMProvider,
      image: { async generateImage() { throw new Error("should not be called — generate_image is always false in this test"); } } as ImageProvider,
      campaign: { async getCampaign() { return { name: "f1 test", characters: [] }; }, async getCampaignPhoto() { return undefined; } } as CampaignSceneSource,
    };

    await registerChunkProcess(boss, {
      pool, campaignsDir,
      getProcessorDeps: () => ({ ...providers, deleteAudioAfterProcessing: false, objectStore, campaignsDir, pool }),
    });
    await runHandler({ campaignId, sessionDbId: dbSessionId, chunkIndex: 0 });

    assert.ok(stoppedMidRun, "setup check: the DM's stop must have actually landed as ENDED while the job was still running");
    const after = await pool.query("SELECT lifecycle, recording, ended_at, end_reason FROM game_sessions WHERE id=$1", [dbSessionId]);
    assert.equal(after.rows[0].lifecycle, "ENDED", "a session the DM stopped mid-chunk must stay ENDED, not come back ACTIVE once the worker's stale snapshot flushes");
    assert.equal(after.rows[0].recording, false);
    assert.ok(after.rows[0].ended_at, "ended_at must not be cleared back to null by the worker's write");
  });
});

/**
 * F6/M03 (code review mutate.log): mutation-tested survivor —
 * deleting the handler's `await session.flush()` call left every existing
 * test green, because they all re-read from Postgres via
 * `session.refreshFromDb()`/direct queries *after* awaiting `runHandler()`,
 * giving the debounced write (session-manager.ts's schedule()/lastWrite
 * chain) time to land anyway. This asserts the DB state the instant the
 * handler's promise resolves, with no refresh/await in between, which is
 * exactly what distinguishes "the handler awaited the write" from "the
 * write happens to land before the test gets around to checking".
 */
test("F6/M03: chunk.process's handler promise only resolves once the chunk's final state is actually persisted, not just scheduled", async () => {
  await withS3Session(async ({ pool, objectStore, campaignsDir, campaignId, dbSessionId }) => {
    const providers = countingProviders();
    const { boss, runHandler } = fakeBoss();

    await registerChunkProcess(boss, {
      pool,
      campaignsDir,
      getProcessorDeps: () => ({
        transcription: providers.transcription,
        llm: providers.llm,
        image: providers.image,
        campaign: providers.campaign,
        deleteAudioAfterProcessing: false,
        objectStore,
        campaignsDir,
        pool,
      }),
    });

    await runHandler({ campaignId, sessionDbId: dbSessionId, chunkIndex: 0 });

    // No refreshFromDb(), no sleep — read Postgres directly, synchronously
    // after the awaited handler call returns.
    const row = await pool.query<{ status: string }>(
      "SELECT status FROM chunks WHERE session_id = $1 AND index = 0",
      [dbSessionId],
    );
    assert.equal(row.rows[0]?.status, "DONE", "the chunk's final status must already be committed to Postgres by the time the job handler's promise resolves");
  });
});
