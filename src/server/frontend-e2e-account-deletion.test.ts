import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { once } from "node:events";
import { chromium, type Browser } from "playwright";
import { createServer, type ServerDeps } from "./server.js";
import { createIdentityProvider } from "../identity/identity.js";
import { CampaignManager } from "../campaign/campaign-manager.js";
import { testPool } from "../testing/test-db.js";
import type { MagicLinkMailer } from "../identity/mailer.js";
import { SessionRegistry } from "../session/session-manager.js";
import { CampaignGraphManager } from "../facts/graph-manager.js";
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

/**
 * Report item 4 (scenekiln-frontend-tests-review.md §"Переписать" #4): the existing
 * monolithic frontend-e2e.test.ts only asserts that *some* alert text appeared after
 * clicking Delete — a 500 with a non-empty error message would pass the same way a
 * real deletion would. This drives the actual hosted-mode delete path (real account,
 * real owned campaign, real DB) and additionally proves the browser made no outgoing
 * request to anything but the local test server, via a Playwright route handler that
 * aborts (and fails the test on) any non-loopback request.
 */
test("Playwright E2E: account deletion actually deletes the owned campaign and logs out, with zero non-loopback egress", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "scenekiln-e2e-delete-"));
  const campaignsDir = path.join(dir, "campaigns");
  const pool = await testPool();
  const mailer = new CapturingMailer();
  const identity = createIdentityProvider("hosted", pool);
  const campaignMgr = new CampaignManager(pool, campaignsDir);
  const graphManager = new CampaignGraphManager(pool);
  const sessions = new SessionRegistry(pool, campaignsDir, 600);

  // SettingsTab/App.tsx read deploymentMode from GET /api/edition (config
  // singleton), not this test's faked getSettings() — see server.ts's
  // /api/edition handler. Must match the "hosted" fixture above or the
  // Account/Privacy card (and its Delete button) never renders.
  const originalMode = config.deploymentMode;
  config.deploymentMode = "hosted";

  const app = createServer({
    sessions,
    campaign: campaignMgr,
    pool,
    campaignsDir,
    publicDir: path.resolve("public"),
    identity,
    auth: { pool, mailer, platformAdminEmails: [] },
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
      deploymentMode: "hosted",
      testMode: false,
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

  // Real login via the magic-link flow (not a hand-crafted cookie) so the test exercises
  // the same path a real user hits, then a real owned campaign so there is something a
  // "fake" deletion (one that just shows an alert) would leave behind.
  const email = `delete-e2e-${crypto.randomUUID()}@example.test`;
  const linkReq = await fetch(`${base}/api/auth/magic-link`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email }),
  });
  assert.equal(linkReq.status, 200);
  const token = tokenFromUrl(mailer.lastUrl!);
  const consume = await fetch(`${base}/api/auth/magic-link/consume?token=${token}`, { method: "POST" });
  assert.equal(consume.status, 200);
  const setCookie = consume.headers.get("set-cookie");
  assert.ok(setCookie?.startsWith("dnd_session="));
  const cookieValue = setCookie!.split(";")[0].split("=")[1];
  const ownerId = ((await consume.json()) as { ownerId: string }).ownerId;
  const accountId = Number(ownerId);

  const campaign = await campaignMgr.createCampaign("Doomed Campaign", "Game Master", ownerId);

  // A second, unrelated account's campaign must survive this deletion untouched —
  // proves the cascade is scoped to the deleted account, not global.
  const otherEmail = `bystander-${crypto.randomUUID()}@example.test`;
  await fetch(`${base}/api/auth/magic-link`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: otherEmail }),
  });
  const otherToken = tokenFromUrl(mailer.lastUrl!);
  const otherConsume = await fetch(`${base}/api/auth/magic-link/consume?token=${otherToken}`, { method: "POST" });
  const otherOwnerId = ((await otherConsume.json()) as { ownerId: string }).ownerId;
  const bystanderCampaign = await campaignMgr.createCampaign("Bystander Campaign", "Someone Else", otherOwnerId);

  let browser: Browser | undefined;
  const blockedRequests: string[] = [];
  try {
    browser = await chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });

    // Structural egress guard: abort (don't just log) any request whose host isn't
    // this test's own 127.0.0.1 server, and record it so the test fails loudly rather
    // than silently passing with a network call nobody noticed.
    await context.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") {
        blockedRequests.push(route.request().url());
        void route.abort();
        return;
      }
      void route.continue();
    });

    await context.addCookies([{ name: "dnd_session", value: cookieValue, domain: "127.0.0.1", path: "/" }]);
    const page = await context.newPage();

    await page.goto(`${base}/app/settings`);
    await page.waitForSelector('h1:has-text("Settings")');

    const deleteBtn = page.locator('button:has-text("Delete my account")');
    await deleteBtn.scrollIntoViewIfNeeded();
    const confirmInput = page.locator('label:has-text("Type delete to confirm") + input, input[spellcheck="false"]');
    await confirmInput.fill("delete");
    assert.equal(await deleteBtn.isDisabled(), false);

    await deleteBtn.click();
    // A successful delete clears the session cookie and redirects to "/" —
    // the old monolithic test stopped at "some alert text appeared".
    await page.waitForURL(`${base}/`, { timeout: 5000 });

    const cookiesAfter = await context.cookies(base);
    assert.ok(!cookiesAfter.some((c) => c.name === "dnd_session"), "session cookie was cleared on delete");

    const me = await (await fetch(`${base}/api/auth/me`, { headers: { cookie: `dnd_session=${cookieValue}` } })).json() as { ownerId?: string };
    assert.equal(me.ownerId, undefined, "old session token no longer resolves to an owner");

    await assert.rejects(() => campaignMgr.getCampaign(campaign.id), /Unknown campaign/, "owned campaign was actually deleted, not just hidden behind an alert");

    const bystanderStillThere = await campaignMgr.getCampaign(bystanderCampaign.id);
    assert.equal(bystanderStillThere.id, bystanderCampaign.id, "a different account's campaign is untouched by this deletion");

    const accountRow = await pool.query<{ email: string | null }>("SELECT email FROM accounts WHERE id = $1", [accountId]);
    assert.equal(accountRow.rows[0]?.email, null, "deleted account row is anonymized, not gone (billing FK retains it)");

    assert.deepEqual(blockedRequests, [], "no request left the local server during account deletion");
  } finally {
    if (browser) await browser.close();
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    await rm(dir, { recursive: true, force: true });
    config.deploymentMode = originalMode;
  }
});
