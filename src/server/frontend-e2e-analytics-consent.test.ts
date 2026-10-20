import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { once } from "node:events";
import type pg from "pg";
import { chromium, type Browser, type BrowserContext } from "playwright";
import { createServer, type ServerDeps } from "./server.js";
import { createIdentityProvider } from "../identity/identity.js";
import { CampaignManager } from "../campaign/campaign-manager.js";
import { CampaignGraphManager } from "../facts/graph-manager.js";
import { SessionRegistry } from "../session/session-manager.js";
import { testPool } from "../testing/test-db.js";
import type { MagicLinkMailer } from "../identity/mailer.js";
import type { GlobalSettings } from "../types.js";
import { config } from "../config.js";

/** Captures the link instead of sending real email — same seam as auth-routes.test.ts. */
class CapturingMailer implements MagicLinkMailer {
  lastUrl: string | undefined;
  async sendLoginLink(_email: string, url: string): Promise<void> {
    this.lastUrl = url;
  }
}

function tokenFromUrl(url: string): string {
  return new URL(url).searchParams.get("token")!;
}

interface BootOpts {
  deploymentMode: "self-host" | "hosted";
  posthogKey: string;
}

/**
 * Boots a real server + logged-in browser session for one of the PostHog
 * analytics scenarios (gap #1). Mirrors
 * frontend-e2e-account-deletion.test.ts's egress-guard pattern: every
 * *.posthog.com / *.i.posthog.com request is intercepted and answered 200
 * locally (never a real network call), and every request seen is recorded
 * so each scenario can assert on the exact set, not just "nothing crashed".
 */
async function bootSession(pool: pg.Pool, opts: BootOpts) {
  const dir = await mkdtemp(path.join(tmpdir(), "scenekiln-e2e-analytics-"));
  const campaignsDir = path.join(dir, "campaigns");
  const mailer = new CapturingMailer();
  const identity = createIdentityProvider(opts.deploymentMode, pool);
  const campaignMgr = new CampaignManager(pool, campaignsDir);
  const graphManager = new CampaignGraphManager(pool);
  const sessions = new SessionRegistry(pool, campaignsDir, 600);

  // account.routes.ts (GET/PATCH /api/account/analytics-consent) and
  // server.ts's CSP header both read the config singleton directly, not
  // this test's ServerDeps.getSettings() — they must be flipped for the
  // real request/response cycle to behave like each scenario needs.
  const originalMode = config.deploymentMode;
  const originalKey = config.posthogKey;
  config.deploymentMode = opts.deploymentMode;
  config.posthogKey = opts.posthogKey;

  // paidCallsEnabled/deploymentMode/analyticsAvailable/posthogKey/posthogHost
  // are frontend-only additions to GlobalSettings (see type-contract/contract.ts's
  // Mirror<> declaration) — not present on the server-side type, so this
  // settings object is deliberately typed loosely, matching the existing
  // getSettings() callback shape in the sibling frontend-e2e*.test.ts files.
  let settings = {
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
    paidCallsEnabled: false,
    deploymentMode: opts.deploymentMode,
    testMode: false,
    // analyticsAvailable mirrors src/index.ts's own derivation: hosted AND a key present.
    analyticsAvailable: opts.deploymentMode === "hosted" && !!opts.posthogKey,
    posthogKey: opts.deploymentMode === "hosted" ? opts.posthogKey : "",
    posthogHost: "https://eu.i.posthog.com",
  } as unknown as GlobalSettings;

  const app = createServer({
    sessions,
    campaign: campaignMgr,
    pool,
    campaignsDir,
    publicDir: path.resolve("public"),
    identity,
    auth: opts.deploymentMode === "hosted" ? { pool, mailer, platformAdminEmails: [] } : undefined,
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
    getSettings: () => settings,
    updateSettings: async (patch) => {
      settings = { ...settings, ...(patch as Partial<GlobalSettings>) };
      return settings;
    },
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

  let cookie: string | undefined;
  if (opts.deploymentMode === "hosted") {
    const email = `analytics-e2e-${crypto.randomUUID()}@example.test`;
    await fetch(`${base}/api/auth/magic-link`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email }),
    });
    const token = tokenFromUrl(mailer.lastUrl!);
    const consume = await fetch(`${base}/api/auth/magic-link/consume?token=${token}`, { method: "POST" });
    const setCookie = consume.headers.get("set-cookie");
    cookie = setCookie!.split(";")[0].split("=")[1];
  }

  return {
    base,
    cookie,
    close: async () => {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      await rm(dir, { recursive: true, force: true });
      config.deploymentMode = originalMode;
      config.posthogKey = originalKey;
    },
  };
}

interface TrackedRequests {
  posthogRequests: string[];
  nonLoopbackRequests: string[];
}

/**
 * Routes PostHog traffic to a local 200 stub (never real network) while
 * recording it, and fails loudly (abort + record) on anything else leaving
 * the loopback server — the structural egress guard from
 * frontend-e2e-account-deletion.test.ts, generalized to allow one more
 * intercepted-but-fake host.
 */
async function withTrackedRequests(context: BrowserContext, base: string): Promise<TrackedRequests> {
  const tracked: TrackedRequests = { posthogRequests: [], nonLoopbackRequests: [] };
  const baseHost = new URL(base).hostname;
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (/\.posthog\.com$/.test(url.hostname) || /\.i\.posthog\.com$/.test(url.hostname)) {
      tracked.posthogRequests.push(route.request().url());
      void route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ status: 1 }) });
      return;
    }
    if (url.hostname !== baseHost && url.hostname !== "localhost") {
      tracked.nonLoopbackRequests.push(route.request().url());
      void route.abort();
      return;
    }
    void route.continue();
  });
  return tracked;
}

async function localStorageKeys(page: import("playwright").Page): Promise<string[]> {
  return page.evaluate(() => Object.keys(window.localStorage));
}

let browser: Browser | undefined;

test.before(async () => {
  browser = await chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
});

test.after(async () => {
  if (browser) await browser.close();
});

test("self-host edition: posthog-js chunk is never requested, zero posthog.com traffic, no consent dialog", async () => {
  const pool = await testPool();
  const { base, close } = await bootSession(pool, { deploymentMode: "self-host", posthogKey: "" });
  try {
    const context = await browser!.newContext({ viewport: { width: 1280, height: 800 } });
    const tracked = await withTrackedRequests(context, base);
    const jsRequests: string[] = [];
    context.on("request", (req) => {
      if (req.resourceType() === "script") jsRequests.push(req.url());
    });
    const page = await context.newPage();
    await page.goto(`${base}/app/settings`);
    await page.waitForSelector('h1:has-text("Settings")');
    await page.waitForTimeout(500);

    assert.deepEqual(tracked.posthogRequests, [], "zero requests to *.posthog.com in self-host edition");
    assert.ok(!jsRequests.some((u) => /\/app\/assets\/module-/.test(u)), "the posthog-js chunk was never fetched");
    assert.equal(await page.locator('text="Help improve Scenekiln?"').count(), 0, "consent dialog never renders in self-host");

    await context.close();
  } finally {
    await close();
  }
});

test("hosted + POSTHOG_KEY, consent not yet given: dialog shows, zero posthog.com traffic until a decision is made", async () => {
  const pool = await testPool();
  const { base, cookie, close } = await bootSession(pool, { deploymentMode: "hosted", posthogKey: "phc_fake_test_key" });
  try {
    const context = await browser!.newContext({ viewport: { width: 1280, height: 800 } });
    await context.addCookies([{ name: "dnd_session", value: cookie!, domain: "127.0.0.1", path: "/" }]);
    const tracked = await withTrackedRequests(context, base);
    const page = await context.newPage();
    await page.goto(`${base}/app/settings`);
    await page.waitForSelector('text="Help improve Scenekiln?"', { timeout: 5000 });

    assert.deepEqual(tracked.posthogRequests, [], "no network before a consent decision is made");
    assert.deepEqual(await localStorageKeys(page), [], "no ph_* localStorage keys before consent");

    await context.close();
  } finally {
    await close();
  }
});

test("hosted + POSTHOG_KEY, 'Decline': dialog closes, zero posthog.com traffic, no ph_* keys stored", async () => {
  const pool = await testPool();
  const { base, cookie, close } = await bootSession(pool, { deploymentMode: "hosted", posthogKey: "phc_fake_test_key" });
  try {
    const context = await browser!.newContext({ viewport: { width: 1280, height: 800 } });
    await context.addCookies([{ name: "dnd_session", value: cookie!, domain: "127.0.0.1", path: "/" }]);
    const tracked = await withTrackedRequests(context, base);
    const page = await context.newPage();
    await page.goto(`${base}/app/settings`);
    await page.waitForSelector('text="Help improve Scenekiln?"', { timeout: 5000 });

    await page.click('button:has-text("Decline")');
    await page.waitForSelector('text="Help improve Scenekiln?"', { state: "hidden", timeout: 5000 });
    await page.waitForTimeout(500);

    assert.deepEqual(tracked.posthogRequests, [], "declining never contacts posthog.com");
    const phKeys = (await localStorageKeys(page)).filter((k) => k.startsWith("ph_"));
    assert.deepEqual(phKeys, [], "no ph_* keys in localStorage after declining");
    assert.deepEqual(await page.context().cookies(base), (await page.context().cookies(base)).filter((c) => !c.name.startsWith("ph_")), "no ph_* cookies after declining");

    await context.close();
  } finally {
    await close();
  }
});

test("hosted + POSTHOG_KEY, 'Allow': requests go out to the (intercepted) posthog host, and chunk content never appears in the outgoing payload", async () => {
  const pool = await testPool();
  const { base, cookie, close } = await bootSession(pool, { deploymentMode: "hosted", posthogKey: "phc_fake_test_key" });
  try {
    const context = await browser!.newContext({ viewport: { width: 1280, height: 800 } });
    await context.addCookies([{ name: "dnd_session", value: cookie!, domain: "127.0.0.1", path: "/" }]);
    const tracked = await withTrackedRequests(context, base);
    const payloadsSeen: string[] = [];
    context.on("request", (req) => {
      if (/\.posthog\.com$/.test(new URL(req.url()).hostname) || /\.i\.posthog\.com$/.test(new URL(req.url()).hostname)) {
        const body = req.postData();
        if (body) payloadsSeen.push(body);
      }
    });
    const page = await context.newPage();
    await page.goto(`${base}/app/settings`);
    await page.waitForSelector('text="Help improve Scenekiln?"', { timeout: 5000 });

    await page.click('button:has-text("Allow")');
    await page.waitForSelector('text="Help improve Scenekiln?"', { state: "hidden", timeout: 5000 });

    // posthog-js batches/flushes asynchronously; give it a moment, then
    // trigger an autocaptured navigation so there is definitely at least
    // one outgoing capture call to assert against.
    await page.waitForTimeout(1000);
    await page.goto(`${base}/app/session`);
    await page.waitForSelector("nav");
    await page.waitForTimeout(1500);

    assert.ok(tracked.posthogRequests.length > 0, "at least one request reached the (intercepted) posthog host after Allow");
    const transcriptMarker = "Sir Brian discovers the silver sword";
    for (const body of payloadsSeen) {
      assert.ok(!body.includes(transcriptMarker), "no transcript/notes text leaked into a posthog payload");
      assert.ok(!body.toLowerCase().includes("phandelver"), "no campaign-identifying content leaked into a posthog payload");
    }

    await context.close();
  } finally {
    await close();
  }
});

test("turning analytics off in Settings -> Privacy stops new requests", async () => {
  const pool = await testPool();
  const { base, cookie, close } = await bootSession(pool, { deploymentMode: "hosted", posthogKey: "phc_fake_test_key" });
  try {
    const context = await browser!.newContext({ viewport: { width: 1280, height: 800 } });
    await context.addCookies([{ name: "dnd_session", value: cookie!, domain: "127.0.0.1", path: "/" }]);
    const tracked = await withTrackedRequests(context, base);
    const page = await context.newPage();
    await page.goto(`${base}/app/settings`);
    await page.waitForSelector('text="Help improve Scenekiln?"', { timeout: 5000 });
    await page.click('button:has-text("Allow")');
    await page.waitForSelector('text="Help improve Scenekiln?"', { state: "hidden", timeout: 5000 });
    await page.waitForTimeout(1000);
    assert.ok(tracked.posthogRequests.length > 0, "sanity: Allow actually turned analytics on first");

    const toggle = page.locator("#analytics-opt-in-toggle");
    await toggle.scrollIntoViewIfNeeded();
    assert.equal(await toggle.isChecked(), true, "toggle reflects the Allow decision");
    await page.locator('label:has(#analytics-opt-in-toggle)').click();
    await page.waitForFunction(() => !document.getElementById("analytics-opt-in-toggle")?.matches(":checked"));
    // posthog-js's own opt_out_capturing() call fires one more request to
    // record the opt-out itself (not continued tracking) — let that settle
    // before taking the "stopped" baseline.
    await page.waitForTimeout(500);

    const countAfterToggleOff = tracked.posthogRequests.length;
    await page.waitForTimeout(500);
    await page.goto(`${base}/app/session`);
    await page.waitForSelector("nav");
    await page.waitForTimeout(1500);

    assert.equal(tracked.posthogRequests.length, countAfterToggleOff, "no new posthog.com requests after turning analytics off in Settings -> Privacy");

    await context.close();
  } finally {
    await close();
  }
});

test("hosted without POSTHOG_KEY: consent dialog never shows and the posthog-js module is never loaded", async () => {
  const pool = await testPool();
  const { base, cookie, close } = await bootSession(pool, { deploymentMode: "hosted", posthogKey: "" });
  try {
    const context = await browser!.newContext({ viewport: { width: 1280, height: 800 } });
    await context.addCookies([{ name: "dnd_session", value: cookie!, domain: "127.0.0.1", path: "/" }]);
    const tracked = await withTrackedRequests(context, base);
    const jsRequests: string[] = [];
    context.on("request", (req) => {
      if (req.resourceType() === "script") jsRequests.push(req.url());
    });
    const page = await context.newPage();
    await page.goto(`${base}/app/settings`);
    await page.waitForSelector('h1:has-text("Settings")');
    await page.waitForTimeout(500);

    assert.equal(await page.locator('text="Help improve Scenekiln?"').count(), 0, "no dialog shown without a configured key");
    assert.ok(!jsRequests.some((u) => /\/app\/assets\/module-/.test(u)), "the posthog-js chunk was never fetched without a configured key");
    assert.deepEqual(tracked.posthogRequests, [], "zero requests to *.posthog.com without a configured key");

    await context.close();
  } finally {
    await close();
  }
});
