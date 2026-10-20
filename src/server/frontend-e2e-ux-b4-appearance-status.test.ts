import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { once } from "node:events";
import { chromium, type Browser } from "playwright";
import { createServer, type ServerDeps } from "./server.js";
import { SessionRegistry } from "../session/session-manager.js";
import { RecordingController } from "../session/recording-controller.js";
import { CampaignManager } from "../campaign/campaign-manager.js";
import { testPool } from "../testing/test-db.js";
import { CampaignGraphManager } from "../facts/graph-manager.js";
import { buildJourney } from "../journey/journey.js";
import { VisualWorkflow } from "../llm/visual-workflow.js";
import { recordConsent } from "../privacy/consent.js";
import { SELF_HOST_ACCOUNT_ID } from "../identity/identity.js";

/**
 * UX review §B4: a GM with one character whose appearance job
 * keeps failing (mirrors the real PaidCallsDisabledError/PAID_CALLS_ENABLED
 * stand failure, not a generic error) must see which character failed and
 * why, and must still be able to start a session instead of dead-ending.
 */
test("Playwright E2E: failed appearance generation shows the real per-character reason, and a session can still be started", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "scenekiln-e2e-b4-"));
  const campaignsDir = path.join(dir, "campaigns");
  const pool = await testPool();

  const campaignMgr = new CampaignManager(pool, campaignsDir);
  const graphManager = new CampaignGraphManager(pool);
  const sessions = new SessionRegistry(pool, campaignsDir, 600);

  const campaign = await campaignMgr.createCampaign("Phandelver Expedition", "Game Master");
  const campaignId = campaign.id;
  await campaignMgr.setCurrentCampaignId(campaignId);
  const added = await campaignMgr.addCharacter(campaignId, "Sir Brian", "A noble knight");
  const character = added.characters.find((c) => c.name === "Sir Brian")!;
  await recordConsent(pool, campaignId, SELF_HOST_ACCOUNT_ID);

  // Every generation attempt fails exactly like the real stand
  // (PAID_CALLS_ENABLED=false) so the banner must surface this real
  // message, not a generic "preparing" placeholder or an opaque error id.
  const failureMessage = 'Paid provider call blocked: openrouter model "google/gemini-3.5-flash". PAID_CALLS_ENABLED is not set to true.';
  const visuals = new VisualWorkflow(campaignMgr, async () => { throw new Error(failureMessage); }, 60_000);
  visuals.queue(campaignId);
  await visuals.idle(campaignId);
  const readinessBefore = await campaignMgr.getVisualReadiness(campaignId);
  assert.equal(readinessBefore.ready, false, "campaign must not be visually ready yet");
  assert.deepEqual(readinessBefore.failedNames, ["Sir Brian"]);

  const controllers = new Map<string, RecordingController>();
  function getController(cId: string): RecordingController {
    let controller = controllers.get(cId);
    if (!controller) {
      controller = new RecordingController({
        getSession: () => sessions.get(cId),
        getProcessorDeps: () => ({
          transcription: { async transcribe() { return { text: "" }; } },
          llm: { async complete() { return "{}"; } },
          image: { async generateImage() { return { imageBuffer: Buffer.from(""), mimeType: "image/png" }; } },
          campaign: campaignMgr,
          deleteAudioAfterProcessing: false,
          getMinChunkSeconds: () => 0,
        }),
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
    // Mirrors src/index.ts: session creation no longer checks readiness itself.
    startSession: async (cId: string, opts: Record<string, unknown>) => { await sessions.get(cId).startNew(cId, 600, opts); },
    continueSession: async (cId: string, sId: string) => { await sessions.get(cId).continueExisting(cId, sId); },
    deleteSession: async (cId: string, sId: string, deletedBy: string) => { await sessions.get(cId).deleteSession(cId, sId, deletedBy); },
    restoreSession: async (cId: string, sId: string) => { await sessions.get(cId).restoreSession(cId, sId); },
    purgeSessionNow: async () => undefined,
    previewSessionRemoval: async () => ({ nodesRemoved: 0, edgesRemoved: 0, nodesRetained: 0 }),
    graph: graphManager,
    stopSession: async (cId: string) => { getController(cId).stopRecording(); sessions.evictIfIdle(cId); },
    beginRecording: (c: string, s: string) => Promise.resolve(getController(c).beginRecording(c, s)),
    pauseRecording: (c: string) => Promise.resolve(getController(c).pauseRecording()),
    resumeRecording: (c: string) => Promise.resolve(getController(c).resumeRecording()),
    recordingHeartbeat: (c: string) => Promise.resolve(getController(c).heartbeat()),
    uploadChunk: (c: string, s: string, buf: Buffer, ct: string, localId: string) => getController(c).uploadChunk(c, s, buf, ct, localId),
    retryChunk: (c: string, id: string) => getController(c).retryChunk(id),
    updateSessionMeta: async () => undefined,
    selectCampaign: async (cId: string) => { await campaignMgr.setCurrentCampaignId(cId); },
    queueVisualGeneration: visuals.queue,
    retryVisualGeneration: (id: string) => visuals.retry(id),
    getSettings: () => ({
      analystModel: "mock/analyst", openrouterModel: "mock/analyst", promptWriterModel: "mock/writer",
      storyModel: "mock/story", transcriptionModel: "mock/whisper", imageModel: "mock/image",
      audioChunkDurationSeconds: 600, maxMinutesWithoutImage: 25, minChunkSeconds: 0,
      previousTranscriptTailEnabled: false, previousTranscriptTailChars: 1500,
      paidCallsEnabled: false, deploymentMode: "self-host", testMode: false,
    }),
    updateSettings: async (patch: Record<string, unknown>) => patch as never,
    uploadCampaignPhoto: (cId: string, buf: Buffer, ct: string) => campaignMgr.setCampaignPhoto(cId, buf, ct),
    clearCampaignPhoto: (cId: string) => campaignMgr.clearCampaignPhoto(cId),
    getCampaignGraph: (cId: string) => graphManager.load(cId),
    getCampaignJourney: (cId: string) => buildJourney(pool, cId),
    askCampaignGraph: async () => ({ answer: "", costUsd: 0 }),
  } as unknown as ServerDeps);

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;

  let browser: Browser | undefined;
  try {
    browser = await chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();

    await page.goto(`${base}/app/session`);
    await page.waitForSelector("nav");
    await page.waitForSelector("select");

    // The readiness banner must show this character's own status + the
    // real failure reason, not a generic "preparing" placeholder.
    await page.waitForSelector(`text=${character.name}`, { timeout: 10000 });
    await page.waitForSelector("text=failed", { timeout: 10000 });
    assert.ok(await page.locator(`text=${character.name}`).first().isVisible(), "the character's own name appears in the readiness banner");
    const reasonText = await page.locator(`li:has-text("${character.name}")`).first().innerText();
    assert.match(reasonText, /PAID_CALLS_ENABLED/, "the real failure reason (not an opaque id) is visible next to the character");

    // Creating a session is still allowed even though readiness isn't met.
    const startNewBtn = page.locator('button:has-text("Start a new session")');
    await startNewBtn.waitFor({ state: "visible", timeout: 5000 });
    await startNewBtn.click();
    const createSessionBtn = page.locator('button:has-text("Create session")');
    await createSessionBtn.waitFor({ state: "visible", timeout: 5000 });
    assert.equal(await createSessionBtn.isDisabled(), false, "Create session must not be disabled by a failed appearance job");
    await createSessionBtn.click();

    const consentBtn = page.locator('button:has-text("Everyone agreed")');
    if (await consentBtn.isVisible({ timeout: 2000 }).catch(() => false)) await consentBtn.click();

    const recordBtn = page.locator('button:has-text("Record")');
    await recordBtn.waitFor({ state: "visible", timeout: 5000 });
    assert.ok(await recordBtn.isVisible(), "a session was created and reached the recording transport, despite the failed appearance job");
  } finally {
    if (browser) await browser.close();
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    await rm(dir, { recursive: true, force: true });
  }
});
