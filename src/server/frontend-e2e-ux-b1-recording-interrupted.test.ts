import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { once } from "node:events";
import { chromium, type Browser } from "playwright";
import { createServer, type ServerDeps } from "./server.js";
import { SessionRegistry, purgeSessionPermanently } from "../session/session-manager.js";
import { RecordingController } from "../session/recording-controller.js";
import { CampaignManager } from "../campaign/campaign-manager.js";
import { testPool } from "../testing/test-db.js";
import { CampaignGraphManager } from "../facts/graph-manager.js";
import { buildJourney } from "../journey/journey.js";
import { runSessionWatchdog } from "../jobs/session-watchdog-job.js";
import type { LLMProvider } from "../llm/provider.js";
import type { TranscriptionProvider } from "../transcription/provider.js";
import type { ImageProvider } from "../image/provider.js";

async function waitUntilEnabled(locator: import("playwright").Locator, timeoutMs = 15000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await locator.isDisabled().catch(() => true))) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("Timed out waiting for element to become enabled");
}

/**
 * UX-B1: start recording, kill the tab (no clean stop —
 * a real tab close never runs React cleanup, pagehide's sendBeacon is
 * best-effort and not guaranteed here), reopen on a fresh page in the same
 * browser context. Must show exactly one "Recording interrupted" state (not
 * RECORDING + "Not recording" side by side) with an enabled Resume button,
 * and Resume must continue the SAME session/chunk sequence with no gap or
 * duplicate — not start a second session.
 */
test("Playwright E2E: tab closed mid-recording shows one interrupted state; Resume continues the same session without gaps or duplicate chunk numbers", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "scenekiln-e2e-ux-b1-"));
  const campaignsDir = path.join(dir, "campaigns");
  const pool = await testPool();

  const campaignMgr = new CampaignManager(pool, campaignsDir);
  const graphManager = new CampaignGraphManager(pool);
  const sessions = new SessionRegistry(pool, campaignsDir, 600);

  const campaign = await campaignMgr.createCampaign("Tab Death Test", "Game Master");
  const campaignId = campaign.id;
  await campaignMgr.setCurrentCampaignId(campaignId);
  const camp1 = await campaignMgr.addCharacter(campaignId, "Sir Brian", "A noble knight");
  const char1 = camp1.characters.find((c) => c.name === "Sir Brian")!;

  const validPng = Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
    "hex",
  );
  await campaignMgr.setCampaignPhoto(campaignId, validPng, "image/png").catch(() => undefined);
  const generating1 = await campaignMgr.beginVisual(campaignId, char1.id);
  await campaignMgr.finishVisual(campaignId, char1.id, generating1?.visualRevision ?? 0, { visual: "A knight in shining armor" });

  const transcription: TranscriptionProvider = { async transcribe() { return { text: "placeholder" }; } };
  const llm: LLMProvider = {
    async complete() {
      return JSON.stringify({
        summary: "s",
        current_scene: { location: "Cave", description: "", characters_present: [] },
        generate_image: false,
        reason: "no new moment",
      });
    },
  };
  const image: ImageProvider = { async generateImage() { return { imageBuffer: Buffer.from("fake-png"), mimeType: "image/png" }; } };

  let resolveFirstChunkDrained: () => void = () => {};
  const firstChunkDrained = new Promise<void>((resolve) => { resolveFirstChunkDrained = resolve; });
  const controllers = new Map<string, RecordingController>();
  function getController(cId: string): RecordingController {
    let controller = controllers.get(cId);
    if (!controller) {
      controller = new RecordingController({
        getSession: () => sessions.get(cId),
        getProcessorDeps: () => ({
          transcription, llm, image, campaign: campaignMgr,
          deleteAudioAfterProcessing: false,
          getMinChunkSeconds: () => 0,
        }),
        // Mirrors the self-host default: a lost heartbeat does not hard-stop
        // the recording on its own 20s timer — only an explicit Stop or a
        // reconnecting client's beginRecording() ends it, matching
        // production's lifecycleWatchdogOwnsDisconnect wiring so this test
        // exercises the same beginRecording() carve-out UX-B1 added.
        lifecycleWatchdogOwnsDisconnect: true,
        onQueueDrained: () => resolveFirstChunkDrained(),
      });
      controllers.set(cId, controller);
    }
    return controller;
  }

  const app = createServer({
    sessions,
    campaign: campaignMgr,
    pool,
    campaignsDir,
    publicDir: path.resolve("public"),
    startSession: async (cId, opts) => { await sessions.get(cId).startNew(cId, 600, opts); },
    continueSession: async (cId, sId) => { await sessions.get(cId).continueExisting(cId, sId); },
    deleteSession: async (cId, sId, deletedBy) => { await sessions.get(cId).deleteSession(cId, sId, deletedBy); },
    restoreSession: async (cId, sId) => { await sessions.get(cId).restoreSession(cId, sId); },
    purgeSessionNow: async (cId, sId) => { await purgeSessionPermanently(pool, campaignsDir, graphManager, undefined, cId, sId); },
    previewSessionRemoval: async () => ({ nodesRemoved: 0, edgesRemoved: 0, nodesRetained: 0 }),
    graph: graphManager,
    stopSession: async (cId) => { getController(cId).stopRecording(); sessions.evictIfIdle(cId); },
    beginRecording: async (c, s) => { await sessions.get(c).syncLifecycleFromDb(); getController(c).beginRecording(c, s); },
    pauseRecording: (c) => Promise.resolve(getController(c).pauseRecording()),
    resumeRecording: (c) => Promise.resolve(getController(c).resumeRecording()),
    recordingHeartbeat: (c) => Promise.resolve(getController(c).heartbeat()),
    uploadChunk: (c, s, buf, ct, localId) => getController(c).uploadChunk(c, s, buf, ct, localId),
    retryChunk: (c, id) => getController(c).retryChunk(id),
    updateSessionMeta: async () => undefined,
    selectCampaign: async (cId) => { await campaignMgr.setCurrentCampaignId(cId); },
    getSettings: () => ({
      analystModel: "mock/analyst", openrouterModel: "mock/analyst", promptWriterModel: "mock/writer",
      storyModel: "mock/story", transcriptionModel: "mock/whisper", imageModel: "mock/image",
      audioChunkDurationSeconds: 600, maxMinutesWithoutImage: 25, minChunkSeconds: 0,
      previousTranscriptTailEnabled: false, previousTranscriptTailChars: 1500,
      paidCallsEnabled: true, deploymentMode: "hosted", testMode: false,
    }),
    updateSettings: async (patch) => patch as never,
    uploadCampaignPhoto: (cId, buf, ct) => campaignMgr.setCampaignPhoto(cId, buf, ct),
    clearCampaignPhoto: (cId) => campaignMgr.clearCampaignPhoto(cId),
    getCampaignGraph: (cId) => graphManager.load(cId),
    getCampaignJourney: (cId) => buildJourney(pool, cId),
    askCampaignGraph: async () => ({ answer: "Found it.", costUsd: 0 }),
    createGraphNode: (cId, input) => graphManager.createNode(cId, input as never),
    updateGraphNode: (cId, nodeId, patch, ver) => graphManager.updateNode(cId, nodeId, patch as never, ver),
    deleteGraphNode: (cId, nodeId, cascade) => graphManager.deleteNode(cId, nodeId, { cascade }),
    createGraphEdge: (cId, input) => graphManager.createEdge(cId, input),
    updateGraphEdge: (cId, edgeId, patch, ver) => graphManager.updateEdge(cId, edgeId, patch, ver),
    deleteGraphEdge: (cId, edgeId) => graphManager.deleteEdge(cId, edgeId),
    getCampaignCards: async () => [],
    reviewCard: async () => {},
    createCard: async () => ({}),
    updateCard: async () => ({}),
    deleteCard: async () => {},
  } as ServerDeps);

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;

  let browser: Browser | undefined;
  try {
    browser = await chromium.launch({
      headless: true,
      args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--no-sandbox", "--disable-dev-shm-usage"],
    });
    const context = await browser.newContext({ permissions: ["microphone"], viewport: { width: 1280, height: 800 } });

    // --- Tab 1: start a session and begin recording ---
    const page1 = await context.newPage();
    await page1.goto(`${base}/app/session`);
    await page1.waitForSelector("nav");

    const startNewBtn = page1.locator('button:has-text("Start a new session")');
    await startNewBtn.click();
    const createSessionBtn = page1.locator('button:has-text("Create session")');
    await createSessionBtn.waitFor({ state: "visible", timeout: 5000 });
    await createSessionBtn.click();
    const consentBtn = page1.locator('button:has-text("Everyone agreed")');
    if (await consentBtn.waitFor({ state: "visible", timeout: 3000 }).then(() => true).catch(() => false)) await consentBtn.click();

    const recordBtn = page1.locator('button:has-text("Record")');
    await recordBtn.waitFor({ state: "visible", timeout: 5000 });
    await recordBtn.click();
    await page1.waitForSelector("text=● REC", { timeout: 15000 });

    // Cut one chunk before the tab dies, so Resume's continuation can be
    // checked for gaps/duplicates against a known chunk-001. The Cut button
    // only enables on the next render after the REC badge appears (it reads
    // a separate client-side hasRecorder flag), so wait for the enabled
    // state itself rather than racing a fixed delay after the badge.
    const cutBtn = page1.locator('button[aria-label="Cut chunk"]');
    await waitUntilEnabled(cutBtn);
    await cutBtn.click();
    await page1.waitForSelector("button:has-text('chunk-001')", { timeout: 15000 });
    await page1.waitForFunction(async (id) => {
      const state = await fetch(`/api/state?campaignId=${id}`).then((r) => r.json());
      return state.chunks?.some((chunk: { id: string; status: string }) => chunk.id === "chunk-001" && chunk.status === "DONE");
    }, campaignId, { timeout: 15000 });
    // DONE can be visible while the processor still has session writes to
    // finish. Let those writes settle before forcing the watchdog clock;
    // otherwise a late ACTIVE write can undo the simulated disconnect.
    await firstChunkDrained;
    await sessions.get(campaignId).flush();

    // --- Tab death: close without any clean stop/pagehide signal reaching
    // the server. Playwright's page.close() fires a normal pagehide, which
    // installPageHideHandler() turns into a best-effort sendBeacon to
    // /session/stop — that's a CLEAN stop, not the tab-death bug this test
    // exercises. Neuter sendBeacon first so that signal never leaves the
    // tab, same as a real crash/OS-kill/lost-connection tab death. ---
    await page1.evaluate(() => { navigator.sendBeacon = () => false; });
    await page1.close();

    // No more heartbeats arrive from the dead tab — fast-forward past the
    // watchdog's HEARTBEAT_GRACE_SECONDS=20s window (session-watchdog-job.ts)
    // and run it once, mirroring what the real 1-minute pg-boss schedule
    // would do: flips lifecycle ACTIVE -> DISCONNECTED so beginRecording()'s
    // resume carve-out (lifecycleState !== "ACTIVE") actually engages.
    await sessions.get(campaignId).flush();
    await pool.query(`UPDATE game_sessions SET last_heartbeat_at = now() - interval '30 seconds' WHERE campaign_id = $1`, [campaignId]);
    await runSessionWatchdog({ pool, enqueueFacts: async () => {} });
    const lifecycle = await pool.query<{ lifecycle: string }>("SELECT lifecycle FROM game_sessions WHERE campaign_id = $1 ORDER BY id DESC LIMIT 1", [campaignId]);
    assert.equal(lifecycle.rows[0]?.lifecycle, "DISCONNECTED");

    // --- Tab 2: a fresh page reopens the same session ---
    const page2 = await context.newPage();
    await page2.goto(`${base}/app/session`);
    await page2.waitForSelector("nav");

    // Exactly one interrupted state — the Resume button, not a disabled
    // "Recording" button sitting next to "Not recording" (the B1 bug).
    const resumeBtn = page2.locator('button:has-text("Resume recording")');
    await resumeBtn.waitFor({ state: "visible", timeout: 15000 });
    assert.equal(await resumeBtn.isDisabled(), false, "Resume recording button is active");
    assert.ok(await page2.locator("text=INTERRUPTED").first().isVisible(), "Badge reads INTERRUPTED, not RECORDING");
    assert.ok(
      await page2.locator("text=Recording interrupted (tab was closed or refreshed)").isVisible(),
      "Single, unambiguous interrupted message",
    );
    // The contradictory old pairing must not be on screen at the same time.
    assert.equal(await page2.locator("text=● REC").count(), 0, "No stale 'REC' indicator alongside the interrupted banner");

    const resumed = page2.waitForResponse((response) => response.url().endsWith(`/sessions/${sessions.get(campaignId).sessionId}/recording/start`) && response.request().method() === "POST");
    await resumeBtn.click();
    const resumeResponse = await resumed;
    assert.equal(resumeResponse.status(), 200, await resumeResponse.text());
    await page2.waitForSelector("text=● REC", { timeout: 15000 });

    // Cut a second chunk post-resume: must be chunk-002 in the SAME
    // session, not chunk-001 of a brand-new one (no gap, no duplicate).
    const cutBtn2 = page2.locator('button[aria-label="Cut chunk"]');
    await waitUntilEnabled(cutBtn2);
    await cutBtn2.click();
    await page2.waitForSelector("button:has-text('chunk-002')", { timeout: 15000 });
    assert.equal(await page2.locator("button:has-text('chunk-001')").count(), 1, "chunk-001 still present exactly once, not duplicated");
    assert.equal(await page2.locator("button:has-text('chunk-002')").count(), 1, "chunk-002 appended once, no gap in numbering");

    const stopBtn = page2.locator('main button[aria-label="Stop"]');
    await stopBtn.click();
    await page2.waitForSelector("text=○ Not recording", { timeout: 5000 });
  } finally {
    if (browser) await browser.close();
    for (const controller of controllers.values()) controller.stopRecording();
    await sessions.get(campaignId).flush();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    await rm(dir, { recursive: true, force: true });
  }
});
