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
import type { LLMProvider } from "../llm/provider.js";
import type { TranscriptionProvider } from "../transcription/provider.js";
import type { ImageProvider } from "../image/provider.js";
import { config } from "../config.js";

test("Playwright E2E: navigation, fact graph, recording with fake mic, 375px responsive, deletion confirmation", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "scenekiln-e2e-frontend-"));
  const campaignsDir = path.join(dir, "campaigns");
  const pool = await testPool();

  const campaignMgr = new CampaignManager(pool, campaignsDir);
  const graphManager = new CampaignGraphManager(pool);
  const sessions = new SessionRegistry(pool, campaignsDir, 600);
  const originalDeploymentMode = config.deploymentMode;

  // Seed campaign + characters
  const campaign = await campaignMgr.createCampaign("Phandelver Expedition", "Game Master");
  const campaignId = campaign.id;
  await campaignMgr.setCurrentCampaignId(campaignId);
  const camp1 = await campaignMgr.addCharacter(campaignId, "Sir Brian", "A noble knight");
  const char1 = camp1.characters.find((c) => c.name === "Sir Brian")!;
  const camp2 = await campaignMgr.addCharacter(campaignId, "Silver Moon", "An elven mage");
  const char2 = camp2.characters.find((c) => c.name === "Silver Moon")!;

  const validPng = Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
    "hex",
  );
  await campaignMgr.setCampaignPhoto(campaignId, validPng, "image/png").catch(() => undefined);

  // Make character visuals ready so session start is allowed
  const generating1 = await campaignMgr.beginVisual(campaignId, char1.id);
  const fin1 = await campaignMgr.finishVisual(campaignId, char1.id, generating1?.visualRevision ?? 0, { visual: "A knight in shining armor" });
  assert.equal(fin1, true, "char1 visual finished");
  const generating2 = await campaignMgr.beginVisual(campaignId, char2.id);
  const fin2 = await campaignMgr.finishVisual(campaignId, char2.id, generating2?.visualRevision ?? 0, { visual: "An elven mage" });
  assert.equal(fin2, true, "char2 visual finished");

  const readiness = await campaignMgr.getVisualReadiness(campaignId);
  assert.equal(readiness.ready, true, "campaign is visually ready");

  // Start active session
  await sessions.get(campaignId).startNew(campaignId, 600, { name: "Expedition 1" });

  // Seed fact graph nodes & connection
  await graphManager.createNode(campaignId, {
    name: "Sir Brian",
    type: "character",
    description: "A knight of the realm",
  });
  await graphManager.createNode(campaignId, {
    name: "Silver Sword",
    type: "item",
    description: "An ancient glowing blade",
  });
  const graph = await graphManager.load(campaignId);
  const brianNode = graph.nodes.find((n) => n.name === "Sir Brian")!;
  const swordNode = graph.nodes.find((n) => n.name === "Silver Sword")!;
  await graphManager.createEdge(campaignId, {
    fromId: brianNode.id,
    toId: swordNode.id,
    type: "owns",
    description: "wields the silver sword",
  });

  // Providers returning deterministic mock data
  const transcription: TranscriptionProvider = {
    async transcribe() {
      return { text: "Sir Brian discovers the silver sword in the dungeon." };
    },
  };
  const llm: LLMProvider = {
    async complete(req) {
      if (req.jsonSchema?.name === "visual_direction") {
        return JSON.stringify({
          shot: "Medium shot",
          environment: "Stone dungeon",
          lighting_mood: "Eerie silver light",
          characters: [{ name: "Sir Brian", action: "holds the sword", pose: null, form: null }],
          focal_element: "silver sword",
        });
      }
      return JSON.stringify({
        summary: "Sir Brian finds the blade.",
        current_scene: {
          location: "Dungeon",
          description: "A mossy crypt.",
          characters_present: [{ name: "Sir Brian", present: true, form: null, condition: null, current_action: "examining sword" }],
          important_visual_elements: ["silver sword"],
        },
        generate_image: true,
        reason: "Discovery of weapon",
      });
    },
  };
  const image: ImageProvider = {
    async generateImage() {
      return { imageBuffer: Buffer.from("fake-png"), mimeType: "image/png" };
    },
  };

  const controllers = new Map<string, RecordingController>();
  function getController(cId: string): RecordingController {
    let controller = controllers.get(cId);
    if (!controller) {
      controller = new RecordingController({
        getSession: () => sessions.get(cId),
        getProcessorDeps: () => ({
          transcription,
          llm,
          image,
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
    startSession: async (cId, opts) => {
      await sessions.get(cId).startNew(cId, 600, opts);
    },
    continueSession: async (cId, sId) => {
      await sessions.get(cId).continueExisting(cId, sId);
    },
    deleteSession: async (cId, sId, deletedBy) => {
      await sessions.get(cId).deleteSession(cId, sId, deletedBy);
    },
    restoreSession: async (cId, sId) => {
      await sessions.get(cId).restoreSession(cId, sId);
    },
    purgeSessionNow: async (cId, sId) => {
      await purgeSessionPermanently(pool, campaignsDir, graphManager, undefined, cId, sId);
    },
    previewSessionRemoval: async () => ({ nodesRemoved: 0, edgesRemoved: 0, nodesRetained: 0 }),
    graph: graphManager,
    stopSession: async (cId) => {
      getController(cId).stopRecording();
      sessions.evictIfIdle(cId);
    },
    beginRecording: (c, s) => Promise.resolve(getController(c).beginRecording(c, s)),
    pauseRecording: (c) => Promise.resolve(getController(c).pauseRecording()),
    resumeRecording: (c) => Promise.resolve(getController(c).resumeRecording()),
    recordingHeartbeat: (c) => Promise.resolve(getController(c).heartbeat()),
    uploadChunk: (c, s, buf, ct, localId) => getController(c).uploadChunk(c, s, buf, ct, localId),
    retryChunk: (c, id) => getController(c).retryChunk(id),
    updateSessionMeta: async () => undefined,
    selectCampaign: async (cId) => { await campaignMgr.setCurrentCampaignId(cId); },
    getSettings: () => ({
      analystModel: "mock/analyst",
      openrouterModel: "mock/analyst",
      promptWriterModel: "mock/writer",
      storyModel: "mock/story",
      transcriptionModel: "mock/whisper",
      imageModel: "mock/image",
      audioChunkDurationSeconds: 600,
      maxMinutesWithoutImage: 25,
      minChunkSeconds: 0,
      previousTranscriptTailEnabled: false,
      previousTranscriptTailChars: 1500,
      paidCallsEnabled: true,
      knowledgeGraphEnabled: true,
      journeyEnabled: true,
      deploymentMode: "hosted",
      testMode: false,
    }),
    updateSettings: async (patch) => patch as never,
    uploadCampaignPhoto: (cId, buf, ct) => campaignMgr.setCampaignPhoto(cId, buf, ct),
    clearCampaignPhoto: (cId) => campaignMgr.clearCampaignPhoto(cId),
    getCampaignGraph: (cId) => graphManager.load(cId),
    getCampaignJourney: (cId) => buildJourney(pool, cId),
    askCampaignGraph: async () => ({ answer: "Found the sword.", costUsd: 0 }),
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
      args: [
        "--use-fake-ui-for-media-stream",
        "--use-fake-device-for-media-stream",
        "--no-sandbox",
        "--disable-dev-shm-usage",
      ],
    });

    const context = await browser.newContext({
      permissions: ["microphone"],
      viewport: { width: 1280, height: 800 },
    });
    const page = await context.newPage();

    // -------------------------------------------------------------------------
    // Сценарий 1: Навигация по вкладкам (Facts, Journey, Session, Settings)
    // -------------------------------------------------------------------------
    await page.goto(`${base}/app/session`);
    await page.waitForSelector("nav");

    // Facts tab (h1 reads "Knowledge" since the Entity Cards rename; route is unchanged)
    await page.click('nav a[href="/app/facts"]');
    await page.waitForURL("**/app/facts");
    await page.waitForSelector('h1:has-text("Knowledge")');
    assert.ok(await page.locator('h1:has-text("Knowledge")').isVisible(), "Facts/Knowledge tab header visible");

    // Journey tab
    await page.click('nav a[href="/app/journey"]');
    await page.waitForURL("**/app/journey");
    await page.waitForSelector('h1:has-text("Journey")');
    assert.ok(await page.locator('h1:has-text("Journey")').isVisible(), "Journey tab header visible");

    // Settings tab
    await page.click('nav a[href="/app/settings"]');
    await page.waitForURL("**/app/settings");
    await page.waitForSelector('h1:has-text("Settings")');
    assert.ok(await page.locator('h1:has-text("Settings")').isVisible(), "Settings tab header visible");

    // Session tab
    await page.click('nav a[href="/app/session"]');
    await page.waitForURL("**/app/session");
    await page.waitForSelector("select");
    const selectText = await page.locator("select").first().innerText();
    assert.match(selectText, /Phandelver Expedition/, "Session tab shows active campaign");

    // -------------------------------------------------------------------------
    // Сценарий 2: Граф: клик по узлу открывает панель деталей, клик по связи переходит к другому узлу
    // -------------------------------------------------------------------------
    await page.click('nav a[href="/app/facts"]');
    await page.waitForURL("**/app/facts");

    // Locate node on canvas
    const brianNodeLocator = page.locator('.react-flow__node:has-text("Sir Brian")').first();
    await brianNodeLocator.waitFor({ state: "visible", timeout: 10000 });
    await brianNodeLocator.click();

    // DetailPanel opens on the side
    const detailPanel = page.locator('h2:has-text("Sir Brian")').first();
    await detailPanel.waitFor({ state: "visible", timeout: 5000 });
    assert.ok(await detailPanel.isVisible(), "Detail panel shows Sir Brian");
    assert.ok(await page.locator("text=Connections (1)").isVisible(), "Shows connection count");

    // Click connection button to navigate to Silver Sword
    const swordConnectionBtn = page.locator('button:has-text("Silver Sword")').first();
    await swordConnectionBtn.waitFor({ state: "visible" });
    await swordConnectionBtn.click();

    // DetailPanel switches to Silver Sword
    await page.waitForSelector('h2:has-text("Silver Sword")', { timeout: 5000 });
    assert.ok(await page.locator('h2:has-text("Silver Sword")').isVisible(), "Detail panel transitioned to Silver Sword node");

    // -------------------------------------------------------------------------
    // Сценарий 3: Сессия: запись на фейковом микрофоне, появление чанка
    // -------------------------------------------------------------------------
    await page.click('nav a[href="/app/session"]');
    await page.waitForURL("**/app/session");

    // Start session if not started
    const startNewBtn = page.locator('button:has-text("Start a new session")');
    if (await startNewBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
      await startNewBtn.click();
      const createSessionBtn = page.locator('button:has-text("Create session")');
      await createSessionBtn.waitFor({ state: "visible", timeout: 5000 });
      await createSessionBtn.click();

      // Handle consent dialog
      const consentBtn = page.locator('button:has-text("Everyone agreed")');
      if (await consentBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
        await consentBtn.click();
      }
    }

    // Wait for Record button in transport bar
    const recordBtn = page.locator('button:has-text("Record")');
    await recordBtn.waitFor({ state: "visible", timeout: 5000 });
    await recordBtn.click();

    // Verify recording status turns to active REC
    await page.waitForSelector("text=● REC", { timeout: 5000 });
    assert.ok(await page.locator("text=● REC").isVisible(), "Transport bar shows recording state");

    // Cut a chunk using the Cut button
    const cutBtn = page.locator('button[aria-label="Cut chunk"]');
    await cutBtn.waitFor({ state: "visible", timeout: 5000 });
    await cutBtn.click();

    // Wait for chunk to be created and appear in the session
    await page.waitForSelector("button:has-text('chunk-001')", { timeout: 15000 });
    assert.ok(await page.locator("button:has-text('chunk-001')").isVisible(), "Uploaded chunk-001 appeared in session");

    // Stop recording
    const stopBtn = page.locator('main button[aria-label="Stop"]');
    await stopBtn.click();
    await page.waitForSelector("text=○ Not recording", { timeout: 5000 });

    // -------------------------------------------------------------------------
    // Сценарий 4: Адаптивность: проверка отсутствия горизонтального скролла на 375px
    // -------------------------------------------------------------------------
    await page.setViewportSize({ width: 375, height: 667 });

    const routesToCheck = ["/app/session", "/app/facts", "/app/journey", "/app/settings", "/how-to-start", "/features"];
    for (const route of routesToCheck) {
      await page.goto(`${base}${route}`);
      if (route.startsWith("/app")) {
        await page.waitForSelector("nav");
      } else {
        await page.waitForSelector("h1");
      }
      // Allow layout to settle
      await page.waitForTimeout(300);

      const overflow = await page.evaluate(() => {
        const overflowingElements: string[] = [];
        const clientWidth = document.documentElement.clientWidth;
        for (const el of document.querySelectorAll("*")) {
          const rect = el.getBoundingClientRect();
          if (rect.right > clientWidth + 1) {
            overflowingElements.push(`${el.tagName}.${(el.className || "").toString().slice(0, 50)} (right=${Math.round(rect.right)}, w=${Math.round(rect.width)})`);
          }
        }
        return {
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
          hasOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          overflowingElements: overflowingElements.slice(0, 15),
        };
      });

      if (overflow.hasOverflow) {
        console.log(`OVERFLOW ELEMENTS ON ${route}:`, overflow.overflowingElements);
      }

      assert.equal(
        overflow.hasOverflow,
        false,
        `No horizontal scroll allowed at 375px viewport on ${route} (scrollWidth=${overflow.scrollWidth}, clientWidth=${overflow.clientWidth})`,
      );
    }

    // -------------------------------------------------------------------------
    // Сценарий 5: Удаление с подтверждением (Account deletion)
    // -------------------------------------------------------------------------
    await page.setViewportSize({ width: 1280, height: 800 });
    // SettingsTab/App.tsx read deploymentMode from GET /api/edition (config
    // singleton), not this test's faked getSettings() — see server.ts's
    // /api/edition handler. Scoped to just this scenario: this test's
    // createServer() has no identity/auth deps (self-host identity path),
    // so flipping config.deploymentMode for the whole test would also
    // change route-gating behavior unrelated to the Account/Privacy card.
    config.deploymentMode = "hosted";
    await page.goto(`${base}/app/settings`);
    await page.waitForSelector('h1:has-text("Settings")');

    // Scroll to AccountPrivacyCard / delete section
    const deleteBtn = page.locator('button:has-text("Delete my account")');
    await deleteBtn.scrollIntoViewIfNeeded();

    // Verify initially disabled
    assert.equal(await deleteBtn.isDisabled(), true, "Delete button is initially disabled");

    // Type wrong confirmation
    const confirmInput = page.locator('label:has-text("Type delete to confirm") + input, input[spellcheck="false"]');
    await confirmInput.fill("wrong-text");
    assert.equal(await deleteBtn.isDisabled(), true, "Delete button remains disabled with invalid input");

    // Type valid confirmation with whitespace & mixed casing
    await confirmInput.fill("  DELETE  ");
    assert.equal(await deleteBtn.isDisabled(), false, "Delete button is enabled when 'DELETE' is entered");

    // Click delete
    await deleteBtn.click();
    await page.waitForSelector('p[role="alert"]', { timeout: 5000 });
    const alertText = await page.locator('p[role="alert"]').innerText();
    assert.ok(alertText.length > 0, "Alert message appeared after delete attempt");
    config.deploymentMode = originalDeploymentMode;

    // -------------------------------------------------------------------------
    // Сценарий 6: /how-to-start scaffold, links from landing footer and React app
    // -------------------------------------------------------------------------
    // 1. Landing footer link check & navigation
    await page.goto(`${base}/`);
    await page.waitForSelector("footer");
    const landingFooterLink = page.locator('footer a[href="/how-to-start"]');
    await landingFooterLink.scrollIntoViewIfNeeded();
    assert.ok(await landingFooterLink.isVisible(), "Landing footer must contain link to /how-to-start");
    await landingFooterLink.click();
    await page.waitForURL(`${base}/how-to-start`);

    // Verify 200 status, title, robots meta
    const howToStartH1 = page.locator('h1:has-text("How to start")');
    assert.ok(await howToStartH1.isVisible(), "How to start page renders h1");
    const robotsContent = await page.locator('meta[name="robots"]').getAttribute("content");
    assert.equal(robotsContent, "noindex", "Scaffold page must render meta name='robots' content='noindex'");

    // Verify eight sections exist in order with 'Coming soon' badges
    const expectedSectionIds = [
      "what-you-need",
      "create-campaign",
      "add-characters",
      "before-the-game",
      "during-the-game",
      "after-the-game",
      "costs",
      "privacy",
    ];
    const sectionLocators = page.locator(".guide-card");
    assert.equal(await sectionLocators.count(), 8, "Must render exactly 8 guide sections");
    for (let i = 0; i < expectedSectionIds.length; i++) {
      const sec = sectionLocators.nth(i);
      const id = await sec.getAttribute("id");
      assert.equal(id, expectedSectionIds[i], `Section #${i + 1} ID must match ${expectedSectionIds[i]}`);
      const badge = sec.locator(".badge-soon");
      assert.ok(await badge.isVisible(), `Section ${expectedSectionIds[i]} must display Coming soon badge`);
    }

    // 2. Screenshots for evidence
    const screenshotsDir = process.env.SCENEKILN_SCREENSHOT_DIR ?? path.join(tmpdir(), "scenekiln-screenshots");
    try {
      const { mkdir } = await import("node:fs/promises");
      await mkdir(screenshotsDir, { recursive: true });
      await page.screenshot({ path: path.join(screenshotsDir, "how-to-start-desktop.png"), fullPage: true });
      await page.setViewportSize({ width: 375, height: 812 });
      await page.screenshot({ path: path.join(screenshotsDir, "how-to-start-mobile-375.png"), fullPage: true });
    } catch {
      // Evidence capture is best-effort
    }

    // 3. React app nav link check & navigation
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${base}/app/session`);
    await page.waitForSelector("nav");
    const appNavLink = page.locator('nav a[href="/how-to-start"]');
    assert.ok(await appNavLink.isVisible(), "React app header must contain link to /how-to-start");
    assert.equal(await appNavLink.getAttribute("target"), "_blank", "Link target should be _blank");

    const [popup] = await Promise.all([
      page.waitForEvent("popup"),
      appNavLink.click(),
    ]);
    await popup.waitForLoadState();
    assert.equal(new URL(popup.url()).pathname, "/how-to-start", "Clicking app nav link resolves to /how-to-start");
    assert.ok(await popup.locator('h1:has-text("How to start")').isVisible(), "Popup shows How to start heading");
    await popup.close();

    // -------------------------------------------------------------------------
    // Сценарий 7: /features overview page, links from landing, how-to-start, and React app
    // -------------------------------------------------------------------------
    // 1. Landing header link check & navigation to /features
    await page.goto(`${base}/`);
    await page.waitForSelector("header.top");
    const landingHeaderFeaturesLink = page.locator('header.top a[href="/features"]');
    assert.ok(await landingHeaderFeaturesLink.isVisible(), "Landing header must contain link to /features");
    await landingHeaderFeaturesLink.click();
    await page.waitForURL(`${base}/features`);

    // Verify 200 status, h1, and robots meta
    const featuresH1 = page.locator('h1:has-text("What Scenekiln supports")');
    assert.ok(await featuresH1.isVisible(), "Features page renders h1 heading");
    const featuresRobots = await page.locator('meta[name="robots"]').getAttribute("content");
    assert.equal(featuresRobots, "index, follow", "Features page must be indexable");

    // Verify 5 groups and all configured feature cards
    const groupSections = page.locator(".feature-group-section");
    assert.equal(await groupSections.count(), 5, "Must render exactly 5 feature groups");

    const featureCards = page.locator(".feature-card");
    const cardCount = await featureCards.count();
    assert.ok(cardCount >= 15, `Must render at least 15 feature cards, got ${cardCount}`);

    // Verify badges (available, provider-dependent, and coming-soon)
    assert.ok(await page.locator(".badge-live").first().isVisible(), "Available badge must be rendered");
    assert.ok(await page.locator(".badge-provider").first().isVisible(), "Provider-dependent badge must be rendered");
    assert.ok(await page.locator(".badge-soon").first().isVisible(), "Coming soon badge must be rendered");

    // Verify image loading
    const sceneExampleImg = page.locator('img[src="/landing/scene-example.jpg"]');
    assert.ok(await sceneExampleImg.isVisible(), "Scene example screenshot must be visible");

    // Footer link check on /features
    const featuresFooterLink = page.locator('footer a[href="/features"]');
    assert.ok(await featuresFooterLink.isVisible(), "Features page footer must contain link to /features");

    // Landing footer link check
    await page.goto(`${base}/`);
    await page.waitForSelector("footer");
    const landingFooterFeaturesLink = page.locator('footer a[href="/features"]');
    assert.ok(await landingFooterFeaturesLink.isVisible(), "Landing footer must contain link to /features");

    // Screenshots for evidence
    try {
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.goto(`${base}/features`);
      await page.waitForSelector("h1");
      await page.screenshot({ path: path.join(screenshotsDir, "features-desktop.png"), fullPage: true });

      await page.setViewportSize({ width: 375, height: 812 });
      await page.screenshot({ path: path.join(screenshotsDir, "features-mobile-375.png"), fullPage: true });
    } catch {
      // Evidence capture is best-effort
    }

    // 2. React app nav link check & navigation to /features
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${base}/app/session`);
    await page.waitForSelector("nav");
    const appFeaturesLink = page.locator('nav a[href="/features"]');
    assert.ok(await appFeaturesLink.isVisible(), "React app header must contain link to /features");
    assert.equal(await appFeaturesLink.getAttribute("target"), "_blank", "Link target should be _blank");

    const [featuresPopup] = await Promise.all([
      page.waitForEvent("popup"),
      appFeaturesLink.click(),
    ]);
    await featuresPopup.waitForLoadState();
    assert.equal(new URL(featuresPopup.url()).pathname, "/features", "Clicking app nav link resolves to /features");
    assert.ok(await featuresPopup.locator('h1:has-text("What Scenekiln supports")').isVisible(), "Popup shows Features heading");
    await featuresPopup.close();
  } finally {
    if (browser) await browser.close();
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    await rm(dir, { recursive: true, force: true });
    config.deploymentMode = originalDeploymentMode;
  }
});
