import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { insertCoreEntity, linkCoreEntitySource } from "../knowledge/core/storage.js";
import { tmpdir } from "node:os";
import path from "node:path";
import { once } from "node:events";
import { chromium, type Browser, type Page } from "playwright";
import { createServer, type ServerDeps } from "./server.js";
import { config } from "../config.js";
import { SessionRegistry, purgeSessionPermanently } from "../session/session-manager.js";
import { RecordingController } from "../session/recording-controller.js";
import { CampaignManager } from "../campaign/campaign-manager.js";
import { testPool } from "../testing/test-db.js";
import { CampaignGraphManager } from "../facts/graph-manager.js";
import { buildJourney } from "../journey/journey.js";
import type { LLMProvider } from "../llm/provider.js";
import type { TranscriptionProvider } from "../transcription/provider.js";
import type { ImageProvider } from "../image/provider.js";
import type { FactNodeType } from "../facts/types.js";

/**
 * responsive layout audit/fix across phone -> 4K TV. Seeds a
 * realistic-sized campaign (20+ graph nodes, 3+ characters, a session with
 * images) from fixture data via the same manager APIs frontend-e2e.test.ts
 * uses — no image/LLM generation calls — then runs every screen at every
 * viewport in the card's matrix against the card's own pass/fail criteria.
 */

const VIEWPORTS = [
  { name: "phone-375x812", width: 375, height: 812 },
  { name: "phone-390x844", width: 390, height: 844 },
  { name: "tablet-768x1024", width: 768, height: 1024 },
  { name: "laptop-1280x800", width: 1280, height: 800 },
  { name: "fhd-1920x1080", width: 1920, height: 1080 },
  { name: "qhd-2560x1440", width: 2560, height: 1440 },
  { name: "uhd-3840x2160", width: 3840, height: 2160 },
] as const;

const APP_ROUTES = ["/app/session", "/app/facts", "/app/journey", "/app/settings"];
const PUBLIC_ROUTES = ["/", "/features", "/how-to-start"];

interface ScreenIssue {
  viewport: string;
  route: string;
  problems: string[];
}

async function checkOverflowAndBoxes(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const problems: string[] = [];
    const clientWidth = document.documentElement.clientWidth;
    if (document.documentElement.scrollWidth > clientWidth + 1) {
      problems.push(`horizontal-scroll: scrollWidth=${document.documentElement.scrollWidth} clientWidth=${clientWidth}`);
    }
    // Nav tab labels must never visually overlap each other (
    // phone-width flex-shrink squeezed labels into each other's space).
    const navItems = Array.from(document.querySelectorAll("nav a, nav button"));
    for (let i = 0; i < navItems.length; i++) {
      for (let j = i + 1; j < navItems.length; j++) {
        const a = (navItems[i] as HTMLElement).getBoundingClientRect();
        const b = (navItems[j] as HTMLElement).getBoundingClientRect();
        const overlap = a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
        if (overlap) {
          problems.push(`nav-overlap: "${navItems[i].textContent?.trim()}" x "${navItems[j].textContent?.trim()}"`);
        }
      }
    }
    // Any interactive control under 44px CSS in either dimension — card's
    // phone criterion, checked everywhere since it costs nothing elsewhere.
    if (window.innerWidth <= 480) {
      for (const el of document.querySelectorAll("button, a[href]")) {
        const r = (el as HTMLElement).getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        if (r.width < 44 || r.height < 44) {
          problems.push(`small-touch-target: <${el.tagName.toLowerCase()}> ${(el.textContent || "").trim().slice(0, 30)} (${Math.round(r.width)}x${Math.round(r.height)})`);
        }
      }
    }
    return problems;
  });
}

test("Responsive matrix: graph/session screens fill the viewport, text scales, no overflow, phone/TV constraints hold", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "scenekiln-e2e-responsive-"));
  const campaignsDir = path.join(dir, "campaigns");
  const pool = await testPool();

  // This sweep alone issues ~130 requests (6 viewports x 7 routes, plus
  // asset fetches) against the same global-IP rate limiter every other
  // route shares — well past the production default (300/min) once run
  // alongside the rest of the offline suite. Raised only for this test's
  // duration; restored in the finally block below.
  const originalRateLimitPerIp = config.rateLimitPerIp;
  config.rateLimitPerIp = 5000;

  const campaignMgr = new CampaignManager(pool, campaignsDir);
  const graphManager = new CampaignGraphManager(pool);
  const sessions = new SessionRegistry(pool, campaignsDir, 600);

  const campaign = await campaignMgr.createCampaign("The Sunken Spire", "Game Master");
  const campaignId = campaign.id;
  await campaignMgr.setCurrentCampaignId(campaignId);

  // 3+ characters, each with a finished visual so session start is allowed.
  const names = ["Sir Brian", "Silver Moon", "Grak the Bold"];
  for (const name of names) {
    const camp = await campaignMgr.addCharacter(campaignId, name, `${name}'s description`);
    const char = camp.characters.find((c) => c.name === name)!;
    const generating = await campaignMgr.beginVisual(campaignId, char.id);
    await campaignMgr.finishVisual(campaignId, char.id, generating?.visualRevision ?? 0, { visual: `${name}, a party member` });
  }

  await sessions.get(campaignId).startNew(campaignId, 600, { name: "Expedition 1" });

  // 20+ graph nodes across every entity type, with enough edges that the
  // dagre/organic layouts and isolated-grid section both actually render.
  const TYPES: FactNodeType[] = ["character", "item", "place", "monster", "event", "faction", "quest"];
  const nodeIds: string[] = [];
  for (let i = 0; i < 24; i++) {
    const type = TYPES[i % TYPES.length];
    const node = await graphManager.createNode(campaignId, {
      name: `${type}-entity-${i}`,
      type,
      description: `Fixture ${type} #${i} for the responsive audit.`,
    });
    nodeIds.push(node.id);
  }
  for (let i = 0; i < nodeIds.length - 1; i += 2) {
    await graphManager.createEdge(campaignId, {
      fromId: nodeIds[i],
      toId: nodeIds[i + 1],
      type: "related_to",
      description: "fixture relation",
    });
  }

  const transcription: TranscriptionProvider = { async transcribe() { return { text: "fixture transcript" }; } };
  const llm: LLMProvider = { async complete() { return JSON.stringify({ summary: "fixture", generate_image: false, reason: "fixture" }); } };
  const image: ImageProvider = { async generateImage() { return { imageBuffer: Buffer.from("fake-png"), mimeType: "image/png" }; } };

  const controllers = new Map<string, RecordingController>();
  function getController(cId: string): RecordingController {
    let controller = controllers.get(cId);
    if (!controller) {
      controller = new RecordingController({
        getSession: () => sessions.get(cId),
        getProcessorDeps: () => ({ transcription, llm, image, campaign: campaignMgr, deleteAudioAfterProcessing: false, getMinChunkSeconds: () => 0 }),
      });
      controllers.set(cId, controller);
    }
    return controller;
  }

  let knowledgeEnabled = false;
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
    beginRecording: (c, s) => Promise.resolve(getController(c).beginRecording(c, s)),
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
      paidCallsEnabled: true, knowledgeNotesEnabled: knowledgeEnabled, deploymentMode: "hosted", testMode: false,
    }),
    updateSettings: async (patch) => patch as never,
    uploadCampaignPhoto: (cId, buf, ct) => campaignMgr.setCampaignPhoto(cId, buf, ct),
    clearCampaignPhoto: (cId) => campaignMgr.clearCampaignPhoto(cId),
    getCampaignGraph: (cId) => graphManager.load(cId),
    getCampaignJourney: (cId) => buildJourney(pool, cId),
    askCampaignGraph: async () => ({ answer: "fixture answer", costUsd: 0 }),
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
  const issues: ScreenIssue[] = [];
  try {
    browser = await chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });

    for (const vp of VIEWPORTS) {
      const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
      context.setDefaultTimeout(60000);
      context.setDefaultNavigationTimeout(60000);
      const page = await context.newPage();

      for (const route of APP_ROUTES) {
        await page.goto(`${base}${route}`);
        await page.waitForSelector("nav");
        if (route === "/app/facts") {
          // Graph canvas mounts once the fixture graph's loaded — wait for a node.
          await page.locator(".react-flow__node").first().waitFor({ state: "visible", timeout: 20000 }).catch(() => undefined);
        }
        await page.waitForTimeout(250);

        const problems = await checkOverflowAndBoxes(page);

        if (route === "/app/facts") {
          // Card criterion: graph fills the viewport, not a fixed pixel box — on
          // >=1920 the canvas must not leave >15% of the viewport as dead space
          // below it (the operator's h-[640px] bug report).
          const metrics = await page.evaluate(() => {
            const canvas = document.querySelector(".react-flow");
            if (!canvas) return null;
            const r = canvas.getBoundingClientRect();
            return { bottom: r.bottom, top: r.top, viewportHeight: window.innerHeight };
          });
          if (metrics && vp.width >= 1920) {
            const deadBelow = metrics.viewportHeight - metrics.bottom;
            const deadFraction = deadBelow / metrics.viewportHeight;
            if (deadFraction > 0.15) {
              problems.push(`graph-dead-space-below: ${Math.round(deadFraction * 100)}% of viewport height (bottom=${Math.round(metrics.bottom)}, viewportHeight=${metrics.viewportHeight})`);
            }
          }
        }

        if (problems.length > 0) issues.push({ viewport: vp.name, route, problems });
      }

      for (const route of PUBLIC_ROUTES) {
        await page.goto(`${base}${route}`);
        await page.waitForSelector(route === "/" ? "footer" : "h1");
        await page.waitForTimeout(250);
        const problems = await checkOverflowAndBoxes(page);
        if (problems.length > 0) issues.push({ viewport: vp.name, route, problems });
      }

      await context.close();
    }

    // TV page: fixed aspect ratios the card calls out — 16:9, 16:10, 21:9, and portrait.
    const tvUrl = `file://${path.resolve("public/tv/index.html")}`;
    const TV_ASPECTS = [
      { name: "16:9-1920x1080", width: 1920, height: 1080 },
      { name: "16:10-1920x1200", width: 1920, height: 1200 },
      { name: "21:9-2560x1080", width: 2560, height: 1080 },
      { name: "portrait-1080x1920", width: 1080, height: 1920 },
    ];
    for (const aspect of TV_ASPECTS) {
      const page = await browser.newPage({ viewport: { width: aspect.width, height: aspect.height } });
      await page.goto(tvUrl);
      // Reveal every corner badge so overlap can actually be observed.
      await page.evaluate(() => {
        for (const id of ["connStatus", "positionBadge", "identityLabel", "pausedBadge", "fullscreenHint", "processingIndicator"]) {
          document.getElementById(id)?.classList.add("visible");
        }
      });
      const boxes = await page.evaluate(() => {
        const ids = ["connStatus", "positionBadge", "identityLabel", "pausedBadge", "fullscreenHint", "processingIndicator"];
        return ids.map((id) => {
          const r = document.getElementById(id)!.getBoundingClientRect();
          return { id, left: r.left, right: r.right, top: r.top, bottom: r.bottom };
        });
      });
      const problems: string[] = [];
      for (let i = 0; i < boxes.length; i++) {
        for (let j = i + 1; j < boxes.length; j++) {
          const a = boxes[i], b = boxes[j];
          const overlap = a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
          if (overlap) problems.push(`tv-badge-overlap: ${a.id} x ${b.id}`);
        }
      }
      if (problems.length > 0) issues.push({ viewport: aspect.name, route: "/tv", problems });
      await page.close();
    }
    knowledgeEnabled = true;
    const sessionRow = await pool.query<{ id: number }>("SELECT id FROM game_sessions WHERE campaign_id = $1 ORDER BY id DESC LIMIT 1", [campaignId]);
    const sessionId = sessionRow.rows[0].id;
    const notes = await pool.query<{ id: string }>(
      "INSERT INTO session_notes (campaign_id, session_id, model, prompt_version, status) VALUES ($1, $2, 'fixture', 'fixture', 'done') RETURNING id",
      [campaignId, sessionId],
    );
    const note = await pool.query<{ id: string }>(
      "INSERT INTO note_records (campaign_id, session_id, notes_id, kind, key, body, text) VALUES ($1, $2, $3, 'entity', 'fixture-npc-1', $4, 'Fixture NPC 1') RETURNING id",
      [campaignId, sessionId, notes.rows[0].id, JSON.stringify({ name: "Fixture NPC 1", type: "character", role: "npc" })],
    );
    for (let i = 1; i <= 35; i++) {
      const card = await insertCoreEntity(pool, {
        campaign_id: campaignId, kind: i < 30 ? "character" : "place", role: i < 30 ? "npc" : "none",
        canonical_name: `Fixture ${i < 30 ? "NPC" : "Place"} ${i}`,
        summary: `A known figure in the campaign. ${i} mentions in the record.`, mention_count: 36 - i,
        last_session_id: i === 1 ? sessionId : null, pinned: i === 2,
      });
      if (i === 1) await linkCoreEntitySource(pool, card.id, note.rows[0].id);
    }
    for (const vp of [
      { width: 390, height: 844 }, { width: 1366, height: 768 },
      { width: 1920, height: 1080 }, { width: 3840, height: 2160 },
    ]) {
      const page = await browser.newPage({ viewport: vp });
      const errors: string[] = [];
      page.on("pageerror", (err) => errors.push(err.message));
      await page.route("**/knowledge/ask", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ answer: "Fixture NPC 1 was last seen in the village.", confidence: "high", citations: [{ kind: "record", id: note.rows[0].id, sessionId, chunkIndex: null }] }) }));
      await page.goto(`${base}/app/facts`);
      await page.locator('[data-testid^="core-card-"]').first().waitFor({ state: "visible" });
      await page.getByPlaceholder("Ask anything about campaign facts, quests, NPCs, or events...").fill("Where was Fixture NPC 1?");
      await page.getByRole("button", { name: "Ask", exact: true }).click();
      await page.getByTestId("qa-answer-panel").waitFor();
      const layout = await page.evaluate(() => {
        const cards = Array.from(document.querySelectorAll('[data-testid^="core-card-"]')) as HTMLElement[];
        const grid = cards[2]?.parentElement;
        const columns = grid ? getComputedStyle(grid).gridTemplateColumns.split(" ").length : 0;
        return { columns, count: cards.length, overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1 };
      });
      assert.equal(layout.count, 35, `all cards rendered at ${vp.width}`);
      assert.equal(layout.overflow, false, `horizontal overflow at ${vp.width}`);
      assert.ok(layout.columns >= (vp.width === 390 ? 1 : vp.width === 1366 ? 4 : 6), `grid columns at ${vp.width}: ${layout.columns}`);
      assert.deepEqual(errors, [], `console errors at ${vp.width}`);
      if (process.env.KNOWLEDGE_SCREENSHOT_DIR && (vp.width === 390 || vp.width === 1920)) {
        await mkdir(process.env.KNOWLEDGE_SCREENSHOT_DIR, { recursive: true });
        await page.screenshot({ path: path.join(process.env.KNOWLEDGE_SCREENSHOT_DIR, `knowledge-${vp.width}.png`), fullPage: true });
      }
      await page.close();
    }
  } finally {
    if (browser) await browser.close();
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    await rm(dir, { recursive: true, force: true });
    config.rateLimitPerIp = originalRateLimitPerIp;
  }

  if (issues.length > 0) {
    console.log("RESPONSIVE MATRIX ISSUES:", JSON.stringify(issues, null, 2));
  }
  assert.equal(issues.length, 0, `Responsive matrix found ${issues.length} issue(s) — see logged detail above.`);
});

test("Settings page header at phone width (390px): \"+ Campaign\" / empty-state text never overlaps the SETTINGS heading, in the no-campaigns-yet state", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "scenekiln-e2e-settings-empty-"));
  const pool = await testPool();
  // Shares its Postgres database with every other test in this file (one DB
  // per test-file process, see testPool()'s docstring) — wipe any campaigns
  // a prior test left behind so this test's no-campaigns-yet state is real.
  await pool.query("DELETE FROM campaigns");
  // Deliberately no campaign created — exercises SettingsTab's campaigns.length
  // === 0 branch (CampaignSelector's "No campaigns yet" text), the state the
  // phone screenshot in showed colliding with the "SETTINGS" <h1>.
  const campaignMgr = new CampaignManager(pool, path.join(dir, "campaigns"));
  const sessions = new SessionRegistry(pool, path.join(dir, "campaigns"), 600);
  const graphManager = new CampaignGraphManager(pool);

  const app = createServer({
    sessions,
    campaign: campaignMgr,
    pool,
    campaignsDir: path.join(dir, "campaigns"),
    publicDir: path.resolve("public"),
    graph: graphManager,
    startSession: async () => undefined,
    continueSession: async () => undefined,
    deleteSession: async () => undefined,
    restoreSession: async () => undefined,
    purgeSessionNow: async () => undefined,
    previewSessionRemoval: async () => ({ nodesRemoved: 0, edgesRemoved: 0, nodesRetained: 0 }),
    stopSession: async () => undefined,
    beginRecording: async () => undefined,
    pauseRecording: async () => undefined,
    resumeRecording: async () => undefined,
    recordingHeartbeat: async () => undefined,
    uploadChunk: async () => ({ chunkId: "n/a" }),
    retryChunk: async () => ({ queued: false }),
    updateSessionMeta: async () => undefined,
    selectCampaign: async () => undefined,
    getSettings: () => ({
      analystModel: "mock/analyst", openrouterModel: "mock/analyst", promptWriterModel: "mock/writer",
      storyModel: "mock/story", transcriptionModel: "mock/whisper", imageModel: "mock/image",
      audioChunkDurationSeconds: 600, maxMinutesWithoutImage: 25, minChunkSeconds: 0,
      previousTranscriptTailEnabled: false, previousTranscriptTailChars: 1500,
      paidCallsEnabled: false, deploymentMode: "self-host", testMode: false,
    }),
    updateSettings: async (patch) => patch as never,
    uploadCampaignPhoto: async () => undefined,
    clearCampaignPhoto: async () => undefined,
    getCampaignGraph: (cId) => graphManager.load(cId),
    getCampaignJourney: async () => ({ stops: [] } as never),
    askCampaignGraph: async () => ({ answer: "", costUsd: 0 }),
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
    browser = await chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    await page.goto(`${base}/app/settings`);
    await page.waitForSelector('h1:has-text("Settings")');
    await page.waitForSelector('text="No campaigns yet — create one"');
    assert.equal(await page.locator('nav a[href="/app/journey"]').count(), 0);
    await page.goto(`${base}/app/journey`);
    await page.getByRole("status").getByText("Journey is disabled.").waitFor();
    assert.equal(await page.locator('nav a[href="/app/journey"]').count(), 0);
    assert.deepEqual(await checkOverflowAndBoxes(page), [], "disabled Journey at 390px must not overflow or overlap");
    await page.goto(`${base}/app/settings`);
    await page.waitForSelector('text="No campaigns yet — create one"');

    const boxes = await page.evaluate(() => {
      const heading = document.querySelector("h1");
      const campaignButton = Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.includes("Campaign"));
      if (!heading || !campaignButton) return null;
      const h = heading.getBoundingClientRect();
      const c = campaignButton.getBoundingClientRect();
      return { h, c };
    });
    assert.ok(boxes, "both the SETTINGS heading and the + Campaign button must be present in the no-campaigns-yet state");
    const { h, c } = boxes!;
    const overlap = h.left < c.right && h.right > c.left && h.top < c.bottom && h.bottom > c.top;
    assert.equal(overlap, false, `SETTINGS heading (${JSON.stringify(h)}) overlaps the + Campaign button (${JSON.stringify(c)}) at 390px`);

    await context.close();
  } finally {
    if (browser) await browser.close();
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    await rm(dir, { recursive: true, force: true });
  }
});
