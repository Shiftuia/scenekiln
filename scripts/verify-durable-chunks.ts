/**
 * ADR 0001 card 7 acceptance e2e: recorded-but-unsent audio chunks survive a
 * tab reload without losing data or double-submitting once the network
 * returns (arch-7 card body, first bullet). Boots a real server against
 * testcontainers Postgres, drives the actual React app in a headless
 * browser, injects a fake MediaRecorder-capable getUserMedia via Chromium's
 * fake device flags (real microphone hardware isn't available here — same
 * tradeoff scripts/live-tests.ts and verify-settings-navigation.mjs make for
 * headless verification), and simulates a dropped connection via Playwright
 * request interception rather than a real network outage.
 *
 *   npx tsx scripts/verify-durable-chunks.ts
 *
 * All pipeline providers are stubs (no real STT/LLM/image calls), no
 * PAID_CALLS_ENABLED. Everything that touches src/config.ts (createServer,
 * db/pool, etc.) is imported dynamically, after the testcontainers Postgres
 * URI is known — config.ts reads DATABASE_URL once at import time.
 */
import { chromium } from "playwright";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { ensureTestPostgres } from "../src/testing/testcontainers-setup.js";
import pg from "pg";

async function main() {
  const container = await ensureTestPostgres(); // also sets process.env.DATABASE_URL / TEST_DATABASE_URL
  if (!container) throw new Error("Standalone verification requires its own Postgres container");
  const dbName = `verify_durable_chunks_${Date.now()}`;
  const adminPool = new pg.Pool({ connectionString: container.getConnectionUri() });
  await adminPool.query(`CREATE DATABASE ${dbName}`);
  await adminPool.end();
  process.env.DATABASE_URL = `${container.getConnectionUri().replace(/\/[^/]*$/, "")}/${dbName}`;

  const { runMigrations } = await import("../src/db/migrate.js");
  const { createPool } = await import("../src/db/pool.js");
  const { createServer } = await import("../src/server/server.js");
  const { SessionRegistry } = await import("../src/session/session-manager.js");
  const { RecordingController } = await import("../src/session/recording-controller.js");
  const { CampaignManager } = await import("../src/campaign/campaign-manager.js");
  type LLMProvider = import("../src/llm/provider.js").LLMProvider;
  type TranscriptionProvider = import("../src/transcription/provider.js").TranscriptionProvider;
  type ImageProvider = import("../src/image/provider.js").ImageProvider;

  const dir = await mkdtemp(path.join(tmpdir(), "verify-durable-chunks-"));
  const campaignsDir = path.join(dir, "campaigns");
  const pool = createPool();
  await runMigrations(pool, path.resolve("migrations"));

  const sessions = new SessionRegistry(pool, campaignsDir, 5 /* short chunk duration so the test doesn't wait */);
  const campaign = new CampaignManager(pool, campaignsDir);

  const transcription: TranscriptionProvider = { async transcribe() { return { text: "party enters a room" }; } };
  const llm: LLMProvider = {
    async complete(req) {
      if (req.jsonSchema?.name === "visual_direction") return JSON.stringify({ shot: "wide", environment: "room", lighting_mood: "dim", characters: [], focal_element: "door" });
      return JSON.stringify({ summary: "s", current_scene: { location: "room", description: "d", characters_present: [], important_visual_elements: [] }, generate_image: false, reason: "no change" });
    },
  };
  const image: ImageProvider = { async generateImage() { throw new Error("must not be called: generate_image is always false in this fixture"); } };

  const controllers = new Map<string, InstanceType<typeof RecordingController>>();
  function getController(campaignId: string) {
    let controller = controllers.get(campaignId);
    if (!controller) {
      controller = new RecordingController({
        getSession: () => sessions.get(campaignId),
        getProcessorDeps: () => ({ transcription, llm, image, campaign, deleteAudioAfterProcessing: false, getMinChunkSeconds: () => 0 }),
      });
      controllers.set(campaignId, controller);
    }
    return controller;
  }

  const app = createServer({
    sessions,
    campaign,
    pool,
    campaignsDir,
    publicDir: path.resolve("public"),
    startSession: async (campaignId: string, opts?: never) => {
      await sessions.get(campaignId).startNew(campaignId, 5, opts);
    },
    continueSession: async () => { throw new Error("not used"); },
    deleteSession: async () => { throw new Error("not used"); },
    stopSession: async (campaignId: string) => { getController(campaignId).stopRecording(); sessions.evictIfIdle(campaignId); },
    beginRecording: (c: string, s: string) => Promise.resolve(getController(c).beginRecording(c, s)),
    pauseRecording: (c: string) => Promise.resolve(getController(c).pauseRecording()),
    resumeRecording: (c: string) => Promise.resolve(getController(c).resumeRecording()),
    recordingHeartbeat: (c: string) => Promise.resolve(getController(c).heartbeat()),
    uploadChunk: (c: string, s: string, buf: Buffer, ct: string | undefined, localId?: string) => getController(c).uploadChunk(c, s, buf, ct, localId),
    retryChunk: (c: string, id: string) => getController(c).retryChunk(id),
    updateSessionMeta: async () => undefined,
    selectCampaign: async (campaignId: string) => { await campaign.setCurrentCampaignId(campaignId); },
    getSettings: () => ({ deploymentMode: "self-host" } as never),
    updateSettings: async (patch: never) => patch,
    uploadCampaignPhoto: (campaignId: string, buffer: Buffer, contentType: string) => campaign.setCampaignPhoto(campaignId, buffer, contentType),
    clearCampaignPhoto: (campaignId: string) => campaign.clearCampaignPhoto(campaignId),
  } as never);

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  const base = `http://127.0.0.1:${address.port}`;

  // Seed campaign + character + photo, and mark the character's visual ready
  // (getVisualReadiness gate) the same way e2e-offline.test.ts does.
  const created = await campaign.createCampaign("Durable Chunks Test", "Game Master");
  await campaign.addCharacter(created.id, "Grimm", "a dwarf");
  await campaign.setCampaignPhoto(created.id, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0]), "image/png").catch(() => undefined);
  const withCharacter = await campaign.getCampaign(created.id);
  const character = withCharacter.characters[0];
  const generating = await campaign.beginVisual(created.id, character.id);
  await campaign.finishVisual(created.id, character.id, generating!.visualRevision ?? 0, { visual: "a dwarf" });
  await fetch(`${base}/api/campaigns/${created.id}/consent`, { method: "POST" });

  const browser = await chromium.launch({ headless: true, args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] });
  const context = await browser.newContext({ permissions: ["microphone"] });
  const page = await context.newPage();
  const chunkPostUrl = new RegExp(`/api/campaigns/${created.id}/sessions/.*/chunks$`);

  let networkBlocked = false;
  await page.route(chunkPostUrl, async (route) => {
    if (networkBlocked) { await route.abort("failed"); return; }
    await route.continue();
  });

  try {
    await page.goto(`${base}/app/session?campaign=${created.id}`, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "+ New session" }).click();
    await page.getByRole("button", { name: "Create session" }).click();
    await page.getByRole("button", { name: /^Record$/ }).click();
    await page.waitForFunction(() => /Recording live\.?/.test(document.body.innerText), null, { timeout: 10_000 });

    // Cut two chunks while "the network" is down (server rejects the upload).
    networkBlocked = true;
    for (let i = 0; i < 2; i++) {
      await page.getByRole("button", { name: "Cut chunk" }).click();
      await sleep(300); // let the recorder actually produce a dataavailable blob before the next cut
    }
    await page.waitForFunction(() => /2\s+(queued|failed)/i.test(document.body.innerText) || /failed/i.test(document.body.innerText), null, { timeout: 5_000 }).catch(() => {});

    const beforeReload = await countRowsInDb(pool, created.id);
    if (beforeReload !== 0) throw new Error(`expected 0 chunks on the server before reload (network was down), got ${beforeReload}`);

    // Reload the tab — this is the actual F1 assertion: does IndexedDB survive?
    networkBlocked = false;
    await page.reload({ waitUntil: "networkidle" });
    await page.waitForFunction(() => /Resuming upload/i.test(document.body.innerText) || true, null, { timeout: 3_000 }).catch(() => {});

    // Give the resumed uploads time to land.
    let chunkCount = 0;
    for (let i = 0; i < 50; i++) {
      chunkCount = await countRowsInDb(pool, created.id);
      if (chunkCount >= 2) break;
      await sleep(200);
    }
    if (chunkCount !== 2) throw new Error(`expected exactly 2 chunks on the server after reload+resume, got ${chunkCount}`);

    console.log(`PASS: both chunks recorded offline were durably queued in IndexedDB and re-uploaded after reload, with no duplicates (server has exactly ${chunkCount} chunk rows).`);
  } finally {
    await browser.close();
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    await pool.end();
    await rm(dir, { recursive: true, force: true });
    const cleanupPool = new pg.Pool({ connectionString: container.getConnectionUri() });
    await cleanupPool.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await cleanupPool.end();
  }
}

async function countRowsInDb(pool: pg.Pool, campaignId: string): Promise<number> {
  const res = await pool.query<{ count: string }>(
    `SELECT count(*) FROM chunks c JOIN game_sessions s ON s.id = c.session_id WHERE s.campaign_id = $1`,
    [campaignId],
  );
  return Number(res.rows[0].count);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
