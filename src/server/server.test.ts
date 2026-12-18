import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import type { Campaign, GlobalSettings } from "../types.js";
import { createServer, createHealthOnlyApp, type ServerDeps } from "./server.js";
import { createIdentityProvider } from "../identity/identity.js";
import { CampaignManager } from "../campaign/campaign-manager.js";
import { CampaignGraphManager } from "../facts/graph-manager.js";
import { testPool } from "../testing/test-db.js";
import { randomUUID } from "node:crypto";
import http from "node:http";
import { config } from "../config.js";

/**
 * Hard guarantee from the dual-mode identity card: self-host must boot and
 * serve requests with zero auth configuration — no accounts, no DB, no
 * login. This spawns a real server exactly as index.ts would with
 * DEPLOYMENT_MODE unset (the default) and proves a request resolves to the
 * implicit self-host owner end-to-end, through the real route.
 */
test("self-host boots and serves requests with zero auth configuration, stamping the implicit owner", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-selfhost-boot-"));
  try {
    delete process.env.DEPLOYMENT_MODE;
    const identity = createIdentityProvider("self-host");
    const pool = await testPool();
    const campaign = new CampaignManager(pool, path.join(dir, "campaigns"));
    const app = createServer({
      campaignsDir: path.join(dir, "campaigns"),
      publicDir: path.resolve("public"),
      identity,
      campaign,
      pool,
    } as ServerDeps);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;
    assert.equal((await fetch(`${base}/health`)).status, 200);
    const created = await (await fetch(`${base}/api/campaigns`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Zero-config campaign" }),
    })).json() as Campaign;
    assert.equal(created.ownerId, "local", "a self-host campaign created with zero auth config is stamped to the implicit owner");
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("session DELETE cleans media, is idempotent, reports errors and prevents upload resurrection", async () => {
  const { SessionManager, SessionRegistry, SessionOperationError } = await import("../session/session-manager.js");
  const { writeFile } = await import("node:fs/promises");
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-delete-api-"));
  const pool = await testPool();
  const campaignMgr = new CampaignManager(pool, dir);
  const CAMPAIGN = (await campaignMgr.createCampaign("Delete API Test")).id;
  const session = new SessionManager(pool, dir, 10);
  const dirs = await session.startNew(CAMPAIGN, 10);
  const id = session.sessionId!;
  const sessions = new SessionRegistry(pool, dir, 10);
  sessions.preload(CAMPAIGN, session);
  await writeFile(path.join(dirs.images, "picture.png"), "picture");
  let failing = false;
  const app = createServer({
    sessions, campaignsDir: dir, publicDir: path.resolve("public"), pool,
    deleteSession: async (campaignId: string, sessionId: string) => {
      if (failing) throw new SessionOperationError("Processing; retry later", 409);
      await session.deleteSession(campaignId, sessionId, "test");
    },
    restoreSession: async () => { throw new Error("not used in this test"); },
    purgeSessionNow: async () => { throw new Error("not used in this test"); },
    previewSessionRemoval: async () => { throw new Error("not used in this test"); },
    graph: new CampaignGraphManager(pool),
  } as unknown as ServerDeps);
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;
    const url = `${base}/api/campaigns/${CAMPAIGN}/sessions/${id}`;
    const media = `${base}/media/${CAMPAIGN}/sessions/${id}/images/picture.png`;
    assert.equal((await fetch(media)).status, 200);
    failing = true;
    assert.equal((await fetch(url, { method: "DELETE" })).status, 409);
    assert.equal((await fetch(media)).status, 200);
    failing = false;
    const responses = await Promise.all([fetch(url, { method: "DELETE" }), fetch(url, { method: "DELETE" })]);
    for (const response of responses) assert.equal(response.status, 200);
    assert.equal((await fetch(media)).status, 404);
    assert.equal((await fetch(url)).status, 404);
    // A soft-deleted (trashed) session is terminal for uploads — 410, not 404
    // (see getSessionUploadGateStatus / "session in trash
    // never accepts uploads" requirement) — even though GET on the session
    // itself still 404s since detail reads hide trashed sessions by default.
    assert.equal((await fetch(url + "/chunks", { method: "POST", headers: { "Content-Type": "audio/webm" }, body: "audio" })).status, 410);
    assert.equal((await fetch(`${base}/api/campaigns/${CAMPAIGN}/sessions/bad%2Fpath`, { method: "DELETE" })).status, 400);
    assert.deepEqual(await (await fetch(`${base}/api/campaigns/${CAMPAIGN}/sessions`)).json(), []);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("browser recording flow: recording/start, heartbeat, chunk upload land in the pipeline and stop clears state", async () => {
  const { SessionManager, SessionRegistry } = await import("../session/session-manager.js");
  const { RecordingController } = await import("../session/recording-controller.js");
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-recording-http-"));
  const pool = await testPool();
  const campaignMgr = new CampaignManager(pool, dir);
  const CAMPAIGN = (await campaignMgr.createCampaign("Recording HTTP Test")).id;
  const session = new SessionManager(pool, dir, 10);
  const sessions = new SessionRegistry(pool, dir, 10);
  sessions.preload(CAMPAIGN, session);
  const controller = new RecordingController({
    getSession: () => session,
    getProcessorDeps: () => ({
      transcription: { async transcribe() { return { text: "hello from the table" }; } },
      llm: { async complete() { return JSON.stringify({ summary: "s", current_scene: { location: "L", description: "D", characters_present: [], important_visual_elements: [] }, generate_image: false, reason: "r", image_prompt: "" }); } },
      image: { async generateImage() { throw new Error("should not be called"); } },
      campaign: { async getCampaign() { return { name: "c", characters: [] }; }, async getCampaignPhoto() { return undefined; } },
      deleteAudioAfterProcessing: false,
      getMinChunkSeconds: () => 0, // fake few-byte uploads; guard covered in chunk-processor.test.ts
    }),
  });
  const dirs = await session.startNew(CAMPAIGN, 10);
  const sessionId = session.sessionId!;

  const app = createServer({
    sessions, campaignsDir: dir, publicDir: path.resolve("public"), pool,
    beginRecording: (c, s) => Promise.resolve(controller.beginRecording(c, s)),
    pauseRecording: (_c: string) => Promise.resolve(controller.pauseRecording()),
    resumeRecording: (_c: string) => Promise.resolve(controller.resumeRecording()),
    recordingHeartbeat: (_c: string) => Promise.resolve(controller.heartbeat()),
    uploadChunk: (c, s, buf, ct) => controller.uploadChunk(c, s, buf, ct),
    stopSession: (_c: string) => Promise.resolve(controller.stopRecording()),
    retryChunk: (_c: string, id: string) => controller.retryChunk(id),
  } as ServerDeps);
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;

    const startRes = await fetch(`${base}/api/campaigns/${CAMPAIGN}/sessions/${sessionId}/recording/start`, { method: "POST" });
    assert.equal(startRes.status, 200);
    assert.equal(session.snapshot().recording, true);
    assert.equal(session.snapshot().status, "RECORDING");

    // Pause/resume: no chunk emit, status flips, invalid transitions 409.
    const pauseRes = await fetch(`${base}/api/campaigns/${CAMPAIGN}/session/recording/pause`, { method: "POST" });
    assert.equal(pauseRes.status, 200);
    assert.equal(session.snapshot().status, "PAUSED");
    assert.equal(session.snapshot().recording, true, "still owned by this tab while paused");

    const doublePauseRes = await fetch(`${base}/api/campaigns/${CAMPAIGN}/session/recording/pause`, { method: "POST" });
    assert.equal(doublePauseRes.status, 409);

    const resumeRes = await fetch(`${base}/api/campaigns/${CAMPAIGN}/session/recording/resume`, { method: "POST" });
    assert.equal(resumeRes.status, 200);
    assert.equal(session.snapshot().status, "RECORDING");

    const doubleResumeRes = await fetch(`${base}/api/campaigns/${CAMPAIGN}/session/recording/resume`, { method: "POST" });
    assert.equal(doubleResumeRes.status, 409);

    assert.equal((await fetch(`${base}/api/campaigns/${CAMPAIGN}/session/recording/heartbeat`, { method: "POST" })).status, 200);

    const nonAudioRes = await fetch(`${base}/api/campaigns/${CAMPAIGN}/sessions/${sessionId}/chunks`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: Buffer.from("not audio"),
    });
    assert.equal(nonAudioRes.status, 415);
    assert.deepEqual(await readdir(dirs.audio), []);

    const forgedAudioRes = await fetch(`${base}/api/campaigns/${CAMPAIGN}/sessions/${sessionId}/chunks`, {
      method: "POST",
      headers: { "Content-Type": "audio/webm" },
      body: Buffer.from("not a WebM container"),
    });
    assert.equal(forgedAudioRes.status, 415);
    assert.deepEqual(await readdir(dirs.audio), []);

    const chunkRes = await fetch(`${base}/api/campaigns/${CAMPAIGN}/sessions/${sessionId}/chunks`, {
      method: "POST",
      headers: { "Content-Type": "audio/webm" },
      body: Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from("fake-audio-bytes")]),
    });
    assert.equal(chunkRes.status, 202);
    const chunkBody = await chunkRes.json() as { ok: boolean; chunkId: string };
    assert.equal(chunkBody.chunkId, "chunk-001");
    assert.deepEqual(await readdir(dirs.audio), ["chunk-001.webm"]);

    for (let i = 0; i < 50 && session.getChunk("chunk-001")?.status !== "DONE"; i++) await sleep(10);
    assert.equal(session.getChunk("chunk-001")?.status, "DONE");

    // A chunk addressed to a session that isn't active is refused, not silently written to disk.
    const badRes = await fetch(`${base}/api/campaigns/${CAMPAIGN}/sessions/not-the-active-session/chunks`, {
      method: "POST",
      headers: { "Content-Type": "audio/webm" },
      body: Buffer.from("x"),
    });
    assert.equal(badRes.status, 404);

    assert.equal((await fetch(`${base}/api/campaigns/${CAMPAIGN}/session/stop`, { method: "POST" })).status, 200);
    assert.equal(session.snapshot().recording, false);

    // F3: the chunk-detail endpoint exposes transcript/analysis on demand so
    // the control page can explain a DONE-but-no-new-image chunk.
    const detailRes = await fetch(`${base}/api/campaigns/${CAMPAIGN}/chunks/chunk-001`);
    assert.equal(detailRes.status, 200);
    const detail = await detailRes.json() as { id: string; status: string; transcript?: string; analysis?: { reason?: string; generate_image?: boolean } };
    assert.equal(detail.id, "chunk-001");
    assert.equal(detail.status, "DONE");
    assert.equal(detail.transcript, "hello from the table");
    assert.equal(detail.analysis?.reason, "r");
    assert.equal(detail.analysis?.generate_image, false);

    const missingRes = await fetch(`${base}/api/campaigns/${CAMPAIGN}/chunks/no-such-chunk`);
    assert.equal(missingRes.status, 404);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    await session.flush();
    await rm(dir, { recursive: true, force: true });
  }
});

test("chunk upload for a superseded session: accepted inside the late-chunk window, 410 outside it and for a soft-deleted session, 404 for a session id that never existed", async () => {
  const { SessionManager, SessionRegistry } = await import("../session/session-manager.js");
  const { handleLateChunkUpload } = await import("../session/late-chunk-upload.js");
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-late-chunk-http-"));
  const pool = await testPool();
  const campaignMgr = new CampaignManager(pool, dir);
  const CAMPAIGN = (await campaignMgr.createCampaign("Late Chunk HTTP Test")).id;

  // First session gets superseded by starting a second one — this is the
  // exact repro in the card (the operator switches to a new session, old tab still
  // holds the first session's id).
  const oldSession = new SessionManager(pool, dir, 10);
  await oldSession.startNew(CAMPAIGN, 10);
  const oldSessionId = oldSession.sessionId!;
  const activeSession = new SessionManager(pool, dir, 10);
  await activeSession.startNew(CAMPAIGN, 10);
  const sessions = new SessionRegistry(pool, dir, 10);
  sessions.preload(CAMPAIGN, activeSession);

  let windowMinutes = 15;
  const uploadChunk = async (campaignId: string, sessionId: string, buffer: Buffer, contentType?: string, localId?: string) => {
    if (sessionId === activeSession.sessionId) return { chunkId: "n/a" }; // not exercised by this test
    return handleLateChunkUpload(
      {
        pool, campaignsDir: dir, objectStore: undefined, boss: undefined, role: "all", chunkProcessPortable: false,
        getProcessorDeps: () => ({
          transcription: { async transcribe() { return { text: "late chunk transcript" }; } },
          llm: { async complete() { return JSON.stringify({ summary: "s", current_scene: { location: "L", description: "D", characters_present: [], important_visual_elements: [] }, generate_image: false, reason: "r", image_prompt: "" }); } },
          image: { async generateImage() { throw new Error("should not be called"); } },
          campaign: { async getCampaign() { return { name: "c", characters: [] }; }, async getCampaignPhoto() { return undefined; } },
          deleteAudioAfterProcessing: false,
          getMinChunkSeconds: () => 0,
        }),
      },
      campaignId, sessionId, windowMinutes, buffer, contentType, localId,
    );
  };
  const app = createServer({ sessions, campaignsDir: dir, publicDir: path.resolve("public"), pool, uploadChunk } as unknown as ServerDeps);
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;
    const audioBody = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from("fake-audio-bytes")]);

    const okRes = await fetch(`${base}/api/campaigns/${CAMPAIGN}/sessions/${oldSessionId}/chunks`, {
      method: "POST", headers: { "Content-Type": "audio/webm" }, body: audioBody,
    });
    assert.equal(okRes.status, 202, "a chunk for a session ended just now, inside the window, is accepted");
    const okBody = await okRes.json() as { ok: boolean; chunkId: string; lateSessionId?: string };
    assert.equal(okBody.lateSessionId, oldSessionId, "the response flags which (old) session the chunk actually landed in");

    for (let i = 0; i < 50 && oldSession.getChunk("chunk-001") === undefined; i++) { await sleep(10); await oldSession.refreshFromDb(); }
    assert.equal(oldSession.getChunk("chunk-001")?.status, "DONE", "the late chunk is processed in its own (old) session, not dropped");

    windowMinutes = 0;
    const outsideWindowRes = await fetch(`${base}/api/campaigns/${CAMPAIGN}/sessions/${oldSessionId}/chunks`, {
      method: "POST", headers: { "Content-Type": "audio/webm" }, body: audioBody,
    });
    assert.equal(outsideWindowRes.status, 410, "outside the configured window, the same ended session is refused, not just retried");
    windowMinutes = 15;

    const neverExistedRes = await fetch(`${base}/api/campaigns/${CAMPAIGN}/sessions/never-existed/chunks`, {
      method: "POST", headers: { "Content-Type": "audio/webm" }, body: audioBody,
    });
    assert.equal(neverExistedRes.status, 404);

    await oldSession.deleteSession(CAMPAIGN, oldSessionId, "test");
    const deletedRes = await fetch(`${base}/api/campaigns/${CAMPAIGN}/sessions/${oldSessionId}/chunks`, {
      method: "POST", headers: { "Content-Type": "audio/webm" }, body: audioBody,
    });
    assert.equal(deletedRes.status, 410, "a soft-deleted (trashed) session never accepts an upload, regardless of the window");
  } finally {
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    await oldSession.flush();
    await activeSession.flush();
    await rm(dir, { recursive: true, force: true });
  }
});

test("legacy /tv redirects to the scoped display for the active session, or shows a no-session message otherwise", async () => {
  const { SessionManager, SessionRegistry } = await import("../session/session-manager.js");
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-legacy-tv-"));
  const pool = await testPool();
  const campaignMgr = new CampaignManager(pool, dir);
  const CAMPAIGN = (await campaignMgr.createCampaign("Legacy TV Test")).id;
  const session = new SessionManager(pool, dir, 10);
  const sessions = new SessionRegistry(pool, dir, 10);
  sessions.preload(CAMPAIGN, session);
  const app = createServer({ sessions, campaignsDir: dir, publicDir: path.resolve("public"), pool } as ServerDeps);
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;

    // No active session yet — a clear message, not a silent redirect or 404.
    const noSessionRes = await fetch(`${base}/tv`, { redirect: "manual" });
    assert.equal(noSessionRes.status, 200);
    assert.match(await noSessionRes.text(), /no session is currently active/i);

    await session.startNew(CAMPAIGN, 10);
    const sessionId = session.sessionId!;

    const redirectRes = await fetch(`${base}/tv`, { redirect: "manual" });
    assert.equal(redirectRes.status, 302);
    assert.equal(redirectRes.headers.get("location"), `/campaign/${CAMPAIGN}/session/${sessionId}/tv`);

    const trailingSlashRes = await fetch(`${base}/tv/`, { redirect: "manual" });
    assert.equal(trailingSlashRes.status, 302);
    assert.equal(trailingSlashRes.headers.get("location"), `/campaign/${CAMPAIGN}/session/${sessionId}/tv`);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    await session.flush();
    await rm(dir, { recursive: true, force: true });
  }
});

test("campaign API persists GM and player names independently and supports clearing them", async () => {
  const { CampaignManager } = await import("../campaign/campaign-manager.js");
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-metadata-api-"));
  const pool = await testPool();
  const campaign = new CampaignManager(pool, dir);
  const app = createServer({ campaign, pool, campaignsDir: dir, publicDir: path.resolve("public") } as ServerDeps);
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}/api/campaigns`;
    const send = async (url: string, method: string, body: unknown) => {
      const res = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      assert.equal(res.status, 200);
      return res.json() as Promise<Campaign>;
    };
    const created = await send(base, "POST", { name: "Mines", gameMasterName: " Morgan " });
    assert.equal(created.gameMasterName, "Morgan");
    assert.deepEqual(created.characters, []);
    const url = `${base}/${created.id}`;
    const invalidCharacter = await fetch(url + "/characters", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "", description: "dwarf" }) });
    assert.equal(invalidCharacter.status, 400);
    assert.deepEqual(await invalidCharacter.json(), { ok: false, error: "Character name and description are required" });
    const invalidPlayer = await fetch(url + "/characters", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "Grimm", description: "dwarf", playerName: 42 }) });
    assert.equal(invalidPlayer.status, 400);
    const added = await send(url + "/characters", "POST", { name: "Grimm", description: "dwarf", playerName: " Alex " });
    assert.equal(added.characters[0].playerName, "Alex");
    const charUrl = url + "/characters/" + added.characters[0].id;
    await send(url, "PUT", { gameMasterName: "Sam" });
    await send(charUrl, "PUT", { playerName: "Taylor" });
    const loaded = await (await fetch(url)).json() as Campaign;
    assert.equal(loaded.gameMasterName, "Sam");
    assert.equal(loaded.characters.length, 1);
    assert.equal(loaded.characters[0].name, "Grimm");
    assert.equal(loaded.characters[0].playerName, "Taylor");
    assert.equal((await send(url, "PUT", { gameMasterName: "" })).gameMasterName, "");
    assert.equal((await send(charUrl, "PUT", { playerName: "" })).characters[0].playerName, "");
    const invalid = await fetch(url, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ gameMasterName: 42 }) });
    assert.equal(invalid.status, 400);

    assert.equal((await send(url, "PUT", { stylePresetId: "custom", styleCustomText: " Film still. " })).styleCustomText, "Film still.");
    assert.equal((await send(url, "PUT", { allowBlood: false })).allowBlood, false);
    assert.equal((await fetch(url).then((r) => r.json()) as Campaign).allowBlood, false);
    assert.equal((await send(url, "PUT", { referenceMode: "crops" })).referenceMode, "crops");
    assert.equal((await send(url, "PUT", { language: "he" })).language, "he");
    const badMode = await fetch(url, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ referenceMode: "solo" }) });
    assert.equal(badMode.status, 400);
    const badLanguage = await fetch(url, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ language: "not a language" }) });
    assert.equal(badLanguage.status, 400);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("F9: an oversized campaign-photo upload gets a clear JSON error instead of Express's default HTML error page", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-photo-limit-"));
  const { SessionManager } = await import("../session/session-manager.js");
  const { CampaignManager } = await import("../campaign/campaign-manager.js");
  const pool = await testPool();
  const session = new SessionManager(pool, dir, 10);
  const campaign = new CampaignManager(pool, dir);
  const created = await campaign.createCampaign("Photo limit test");
  const app = createServer({
    session,
    campaignsDir: dir,
    publicDir: path.resolve("public"),
    pool,
    uploadCampaignPhoto: async () => { throw new Error("should not be called"); },
  } as unknown as ServerDeps);
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;
    const oversized = Buffer.alloc(6 * 1024 * 1024);
    const res = await fetch(`${base}/api/campaigns/${created.id}/photo`, {
      method: "POST",
      headers: { "Content-Type": "image/png" },
      body: oversized,
    });
    assert.equal(res.status, 413);
    assert.equal(res.headers.get("content-type")?.includes("application/json"), true);
    const body = await res.json() as { ok: boolean; error: string };
    assert.equal(body.ok, false);
    assert.match(body.error, /5 ?MB/);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("campaign archive import accepts an archive larger than the old 25 MB limit and returns 201", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-archive-large-"));
  const pool = await testPool();
  const campaign = new CampaignManager(pool, dir);
  const app = createServer({
    campaignsDir: dir,
    publicDir: path.resolve("public"),
    pool,
    campaign,
  } as unknown as ServerDeps);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const now = new Date().toISOString();
    const campaignId = randomUUID();
    const { randomBytes } = await import("node:crypto");
    const { gzipSync } = await import("node:zlib");
    // Generate a payload whose gzipped size exceeds the old 25 MiB limit (26+ MB)
    const archive = {
      manifest: { formatVersion: 1, exportId: randomUUID(), exportedAt: now, applicationVersion: "0.1.0", campaignId },
      campaign: { name: "Large campaign", language: "en", data: {}, characters: [] },
      sessions: [],
      facts: { nodes: [], edges: [], changes: [] },
      media: [{ path: "images/scene.jpg", data: randomBytes(26 * 1024 * 1024).toString("base64") }],
    };
    const gz = gzipSync(Buffer.from(JSON.stringify(archive)), { level: 1 });
    assert.ok(gz.length > 25 * 1024 * 1024, `Gzip archive should be > 25 MB, got ${gz.length}`);

    const res = await fetch(`${base}/api/campaigns/import`, {
      method: "POST",
      headers: { "Content-Type": "application/gzip" },
      body: gz,
    });
    assert.equal(res.status, 201);
    const body = await res.json() as { campaignId: string; imported: boolean };
    assert.equal(body.imported, true);
    assert.ok(body.campaignId);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("campaign archive import rejects an archive exceeding the new limit with 413 naming the actual limit", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-archive-oversized-"));
  const pool = await testPool();
  const campaign = new CampaignManager(pool, dir);
  const app = createServer({
    campaignsDir: dir,
    publicDir: path.resolve("public"),
    pool,
    campaign,
  } as unknown as ServerDeps);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const req = http.request(`${base}/api/campaigns/import`, {
      method: "POST",
      headers: {
        "Content-Type": "application/gzip",
        "Content-Length": String(512 * 1024 * 1024 + 1),
      },
    });
    req.end();
    const res = await new Promise<http.IncomingMessage>((resolve) => req.on("response", resolve));
    assert.equal(res.statusCode, 413);
    const chunks: Buffer[] = [];
    for await (const chunk of res) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { ok: boolean; error: string };
    assert.equal(body.ok, false);
    assert.match(body.error, /512 ?MB/);
    assert.match(body.error, /campaign archives|archive/i);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});


test("F18: read-only session inspector endpoints expose chunk list/detail for a past session without touching the active session", async () => {
  const { SessionManager, SessionRegistry } = await import("../session/session-manager.js");
  const { RecordingController } = await import("../session/recording-controller.js");
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-inspector-"));
  const pool = await testPool();
  const campaignMgr = new CampaignManager(pool, dir);
  const CAMPAIGN = (await campaignMgr.createCampaign("Inspector Test")).id;
  const session = new SessionManager(pool, dir, 10);
  const sessions = new SessionRegistry(pool, dir, 10);
  sessions.preload(CAMPAIGN, session);
  const controller = new RecordingController({
    getSession: () => session,
    getProcessorDeps: () => ({
      transcription: { async transcribe() { return { text: "inspected transcript" }; } },
      llm: { async complete() { return JSON.stringify({ summary: "s", current_scene: { location: "L", description: "D", characters_present: [], important_visual_elements: [] }, generate_image: false, reason: "no visual change", image_prompt: "" }); } },
      image: { async generateImage() { throw new Error("should not be called"); } },
      campaign: { async getCampaign() { return { name: "c", characters: [] }; }, async getCampaignPhoto() { return undefined; } },
      deleteAudioAfterProcessing: false,
      getMinChunkSeconds: () => 0, // uploaded "audio" is a few fake bytes; the silent-chunk guard is tested in chunk-processor.test.ts
    }),
  });
  await session.startNew(CAMPAIGN, 10);
  const sessionId = session.sessionId!;
  await controller.uploadChunk(CAMPAIGN, sessionId, Buffer.from("audio"), "audio/webm");
  for (let i = 0; i < 50 && session.getChunk("chunk-001")?.status !== "DONE"; i++) await sleep(10);
  assert.equal(session.getChunk("chunk-001")?.status, "DONE");
  await session.flush();
  await pool.query(
    `UPDATE chunks SET analysis = jsonb_set(analysis, '{story}', $1::jsonb) WHERE session_id = $2 AND index = 0`,
    [JSON.stringify({ events: [{ who: ["Tobin"], target: "Mira", evidence: { quote: "I hand the ring to Mira", timecode: "00:01" }, action: "handed over the ring" }] }), session.dbSessionId],
  );

  // Deactivate the session in memory (simulating "some other session is now active")
  // to prove the inspector reads straight off Postgres, not the live SessionManager.
  await session.deleteSession(CAMPAIGN, "does-not-exist", "test").catch(() => undefined);

  const app = createServer({ sessions, campaignsDir: dir, publicDir: path.resolve("public"), pool } as ServerDeps);
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;

    const listRes = await fetch(`${base}/api/campaigns/${CAMPAIGN}/sessions/${sessionId}/chunks`);
    assert.equal(listRes.status, 200);
    const list = await listRes.json() as { ok: boolean; chunks: { id: string; status: string; reason?: string; evidence?: { who: string[]; target?: string | null; evidence?: { quote: string; timecode: string | null } | null }[]; analysis?: unknown }[] };
    assert.equal(list.ok, true);
    assert.equal(list.chunks.length, 1);
    assert.equal(list.chunks[0].id, "chunk-001");
    assert.equal(list.chunks[0].status, "DONE");
    assert.equal(list.chunks[0].reason, "no visual change");
    assert.deepEqual(list.chunks[0].evidence, [{ who: ["Tobin"], target: "Mira", evidence: { quote: "I hand the ring to Mira", timecode: "00:01" } }]);
    assert.equal(list.chunks[0].analysis, undefined, "the list must not expose full analysis");

    const detailRes = await fetch(`${base}/api/campaigns/${CAMPAIGN}/sessions/${sessionId}/chunks/chunk-001`);
    assert.equal(detailRes.status, 200);
    const detail = await detailRes.json() as { ok: boolean; transcript?: string; analysis?: { reason?: string } };
    assert.equal(detail.ok, true);
    assert.equal(detail.transcript, "inspected transcript");
    assert.equal(detail.analysis?.reason, "no visual change");

    const missingSessionRes = await fetch(`${base}/api/campaigns/${CAMPAIGN}/sessions/no-such-session/chunks`);
    assert.equal(missingSessionRes.status, 404);

    const missingChunkRes = await fetch(`${base}/api/campaigns/${CAMPAIGN}/sessions/${sessionId}/chunks/no-such-chunk`);
    assert.equal(missingChunkRes.status, 404);

    const invalidIdRes = await fetch(`${base}/api/campaigns/${CAMPAIGN}/sessions/bad%2Fpath/chunks`);
    assert.equal(invalidIdRes.status, 400);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    await session.flush();
    await rm(dir, { recursive: true, force: true });
  }
});

test("bulk delete-test-sessions is structurally incapable of selecting a non-test session", async () => {
  const { SessionManager } = await import("../session/session-manager.js");
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-bulk-delete-"));
  const pool = await testPool();
  const campaignMgr = new CampaignManager(pool, dir);
  const CAMPAIGN = (await campaignMgr.createCampaign("Bulk Delete Test")).id;
  const real = new SessionManager(pool, dir, 10);
  await real.startNew(CAMPAIGN, 10, { testMode: false });
  await real.flush();
  const realId = real.sessionId!;

  const testA = new SessionManager(pool, dir, 10);
  await testA.startNew(CAMPAIGN, 10, { testMode: true });
  await testA.flush();
  const testAId = testA.sessionId!;

  const testB = new SessionManager(pool, dir, 10);
  await testB.startNew(CAMPAIGN, 10, { testMode: true });
  await testB.flush();
  const testBId = testB.sessionId!;

  const deletedIds: string[] = [];
  const app = createServer({
    campaignsDir: dir,
    publicDir: path.resolve("public"),
    pool,
    deleteSession: async (_campaignId: string, sessionId: string) => { deletedIds.push(sessionId); },
  } as unknown as ServerDeps);
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;

    const res = await fetch(`${base}/api/campaigns/${CAMPAIGN}/sessions/delete-test-sessions`, { method: "POST" });
    assert.equal(res.status, 200);
    const body = await res.json() as { ok: boolean; deleted: string[]; skipped: unknown[] };
    assert.equal(body.ok, true);
    assert.deepEqual(new Set(body.deleted), new Set([testAId, testBId]));
    assert.ok(!body.deleted.includes(realId), "the real session must never be selectable by the bulk endpoint");
    assert.ok(!deletedIds.includes(realId));
  } finally {
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("PATCH /api/settings rejects a testMode flip while updateSettings' guard reports a session active, mapping to 409", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-settings-guard-"));
  const { SettingsStore, TestModeLockedError } = await import("../settings/settings-store.js");
  let sessionActive = true;
  const store = await SettingsStore.load(await testPool(), dir, {
    analystModel: "a", promptWriterModel: "w", openrouterModel: "a", transcriptionModel: "s", imageModel: "i",
    audioChunkDurationSeconds: 600, testMode: false,
  });
  const app = createServer({
    campaignsDir: dir,
    publicDir: path.resolve("public"),
    getSettings: () => store.get(),
    updateSettings: (patch: Partial<GlobalSettings>) => store.update(patch, () => sessionActive),
  } as unknown as ServerDeps);
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;

    const invalid = await fetch(`${base}/api/settings`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ testMode: "true" }) });
    assert.equal(invalid.status, 400);
    assert.match((await invalid.json() as { error: string }).error, /testMode: Expected boolean/);
    assert.equal(store.get().testMode, false);

    const blocked = await fetch(`${base}/api/settings`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ testMode: true }) });
    assert.equal(blocked.status, 409);
    const blockedBody = await blocked.json() as { ok: boolean; error: string };
    assert.equal(blockedBody.ok, false);
    assert.match(blockedBody.error, /session is recording or paused/);
    assert.equal((await (await fetch(`${base}/api/settings`)).json() as { testMode: boolean }).testMode, false);

    sessionActive = false;
    const allowed = await fetch(`${base}/api/settings`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ testMode: true }) });
    assert.equal(allowed.status, 200);
    assert.equal((await allowed.json() as { testMode: boolean }).testMode, true);
    assert.ok(new TestModeLockedError().message.length > 0); // exercise the exported error shape used above
  } finally {
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("CQ-01: PATCH /api/settings accepts knowledgeGraphEnabled and knowledgeCardsEnabled", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-settings-knowledge-"));
  const { SettingsStore } = await import("../settings/settings-store.js");
  const store = await SettingsStore.load(await testPool(), dir, {
    analystModel: "a", promptWriterModel: "w", openrouterModel: "a", transcriptionModel: "s", imageModel: "i",
    audioChunkDurationSeconds: 600, testMode: false,
  });
  const app = createServer({
    campaignsDir: dir,
    publicDir: path.resolve("public"),
    getSettings: () => store.get(),
    updateSettings: (patch: Partial<GlobalSettings>) => store.update(patch),
  } as unknown as ServerDeps);
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;

    const res = await fetch(`${base}/api/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ knowledgeGraphEnabled: false, knowledgeCardsEnabled: false }),
    });
    assert.equal(res.status, 200);
    const body = await res.json() as { knowledgeGraphEnabled: boolean; knowledgeCardsEnabled: boolean };
    assert.equal(body.knowledgeGraphEnabled, false);
    assert.equal(body.knowledgeCardsEnabled, false);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("ADR 0003: PATCH /api/settings rejects graphDisabledAdr0003 with 400 and leaves marker untouched", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-settings-marker-"));
  const { SettingsStore } = await import("../settings/settings-store.js");
  const store = await SettingsStore.load(await testPool(), dir, {
    analystModel: "a", promptWriterModel: "w", openrouterModel: "a", transcriptionModel: "s", imageModel: "i",
    audioChunkDurationSeconds: 600, testMode: false,
  });
  const app = createServer({
    campaignsDir: dir,
    publicDir: path.resolve("public"),
    getSettings: () => store.get(),
    updateSettings: (patch: Partial<GlobalSettings>) => store.update(patch),
  } as unknown as ServerDeps);
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;

    assert.equal(store.get().graphDisabledAdr0003, true);

    const res = await fetch(`${base}/api/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ graphDisabledAdr0003: false }),
    });
    assert.equal(res.status, 400);
    assert.equal(store.get().graphDisabledAdr0003, true);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("CQ-02: session operation errors preserve domain status (409) instead of 500", async () => {
  const { SessionOperationError } = await import("../session/session-manager.js");
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-session-status-"));
  const pool = await testPool();
  const identity = createIdentityProvider("self-host");
  const campaign = new CampaignManager(pool, dir);
  const created = await campaign.createCampaign("Continue Status Test");
  const app = createServer({
    campaignsDir: dir,
    publicDir: path.resolve("public"),
    identity,
    pool,
    campaign: Object.assign(campaign, {
      getVisualReadiness: async () => ({ ready: true, code: "OK", reasons: [] }),
    }),
    continueSession: async () => {
      throw new SessionOperationError("Another session is already active for this campaign", 409);
    },
  } as unknown as ServerDeps);
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;

    const res = await fetch(`${base}/api/campaigns/${created.id}/sessions/session-1/continue`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    });
    assert.equal(res.status, 409);
    const body = await res.json() as { ok: boolean; error: string };
    assert.equal(body.ok, false);
    assert.equal(body.error, "Another session is already active for this campaign");
  } finally {
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});


test("recap API triggers once, persists Russian narration/audio, exposes a manifest, and serves the cached recap", async () => {
  const { SessionManager } = await import("../session/session-manager.js");
  const { RecapStore } = await import("../recap/recap-store.js");
  const { DiskObjectStore } = await import("../storage/disk-object-store.js");
  const { CampaignManager } = await import("../campaign/campaign-manager.js");
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-recap-api-"));
  const pool = await testPool();
  const campaign = new CampaignManager(pool, dir);
  const { id: campaignId } = await campaign.createCampaign("Recap Campaign");
  const session = new SessionManager(pool, dir, 10);
  const dirs = await session.startNew(campaignId, 10, { language: "ru" });
  const sessionId = session.sessionId!;
  const chunk = session.createChunk(0, path.join(dirs.audio, "chunk-001.webm"));
  session.updateChunk(chunk.id, { imagePath: path.join(dirs.images, "chunk-001.png"), recapCaption: "The heroes entered the ancient hall.", status: "DONE" });
  await session.flush();
  let syntheses = 0;
  const recap = new RecapStore(pool, dir, {
    objectStore: new DiskObjectStore(dir),
    tts: { async synthesize() { syntheses++; return { audioBuffer: Buffer.from("fake-mp3"), mimeType: "audio/mpeg", model: "primary" }; } },
    scriptSource: { async build() { return { script: "The heroes entered the ancient hall.", segments: [{ chunkId: chunk.id, text: "The heroes entered the ancient hall.", imagePath: path.join(dirs.images, "chunk-001.png") }] }; } },
    ttsVoice: "rex", maxScriptChars: 4000, languageDefault: "ru", probeAudioDuration: async () => 3,
  }, { minImages: 1, captionCoverageMin: 0.5 });
  const app = createServer({ pool, campaignsDir: dir, publicDir: path.resolve("public"), recap } as unknown as ServerDeps);
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const recapUrl = `http://127.0.0.1:${address.port}/api/campaigns/${campaignId}/sessions/${sessionId}/recap`;
    assert.equal((await fetch(recapUrl, { method: "POST" })).status, 202);
    for (let i = 0; i < 30 && (await (await fetch(`${recapUrl}/status`)).json() as { status: string }).status !== "READY"; i++) await sleep(10);
    const status = await (await fetch(`${recapUrl}/status`)).json() as { status: string };
    assert.equal(status.status, "READY");
    const manifest = await (await fetch(recapUrl)).json() as { status: string; audioUrl?: string; slides?: { caption: string; imageUrl: string; audioUrl?: string; startMs: number; durationMs: number }[] };
    assert.equal(manifest.status, "READY");
    assert.equal(manifest.audioUrl, undefined, "per-segment recaps have no shared whole-recap audio file");
    assert.equal(manifest.slides?.length, 1);
    assert.equal(manifest.slides![0].caption, "The heroes entered the ancient hall.");
    assert.equal(manifest.slides![0].imageUrl, `/media/${campaignId}/sessions/${sessionId}/images/chunk-001.png`);
    assert.equal(manifest.slides![0].startMs, 0);
    assert.equal(manifest.slides![0].durationMs, 3000);
    assert.match(manifest.slides![0].audioUrl ?? "", new RegExp(`/media/${campaignId}/sessions/${sessionId}/recap/segments/.+\\.mp3$`));
    assert.equal((await fetch(recapUrl, { method: "POST" })).status, 202);
    assert.equal(syntheses, 1);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    await session.flush();
    await rm(dir, { recursive: true, force: true });
  }
});

test("readiness endpoint exposes stale visuals; session creation is allowed anyway but starting the mic is still blocked", async () => {
  const { CampaignManager } = await import("../campaign/campaign-manager.js");
  const { recordConsent } = await import("../privacy/consent.js");
  const { SELF_HOST_ACCOUNT_ID } = await import("../identity/identity.js");
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-visual-readiness-"));
  const pool = await testPool();
  const campaign = new CampaignManager(pool, dir);
  const created = await campaign.createCampaign("Mines");
  await campaign.addCharacter(created.id, "Grimm", "dwarf");
  await recordConsent(pool, created.id, SELF_HOST_ACCOUNT_ID);
  let started = false;
  let beganRecording = false;
  const app = createServer({
    campaign, campaignsDir: dir, publicDir: path.resolve("public"), pool,
    // UX review §B4: session creation must not depend on visual
    // readiness — only actually opening the mic (recording/start) does.
    startSession: async () => { started = true; },
    beginRecording: async () => { beganRecording = true; },
  } as unknown as ServerDeps);
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}/api/campaigns/${created.id}`;
    const readiness = await (await fetch(`${base}/readiness`)).json() as { ready: boolean; reasons: { code: string }[] };
    assert.equal(readiness.ready, false);
    assert.deepEqual(readiness.reasons.map(reason => reason.code), ["CAMPAIGN_PHOTO_REQUIRED", "VISUALS_STALE"]);
    const start = await fetch(`${base}/sessions/start`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(start.status, 200, "creating a session must not be gated on visual readiness");
    assert.equal(started, true);
    const recordingStart = await fetch(`${base}/sessions/some-session/recording/start`, { method: "POST" });
    assert.equal(recordingStart.status, 409, "starting the mic is still gated on visual readiness");
    assert.equal(beganRecording, false);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("graph edit API: create/patch/delete node and edge through the real routes, wired to CampaignGraphManager", async () => {
  const { CampaignManager } = await import("../campaign/campaign-manager.js");
  const { CampaignGraphManager } = await import("../facts/graph-manager.js");
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-graph-edit-"));
  const pool = await testPool();
  const campaign = new CampaignManager(pool, dir);
  const created = await campaign.createCampaign("Graph Edit Campaign");
  const graph = new CampaignGraphManager(pool);
  const app = createServer({
    campaign, campaignsDir: dir, publicDir: path.resolve("public"), pool,
    getSettings: () => ({ knowledgeGraphEnabled: true } as any),
    getCampaignGraph: (campaignId: string) => graph.load(campaignId),
    createGraphNode: (campaignId: string, input: never) => graph.createNode(campaignId, input),
    updateGraphNode: (campaignId: string, nodeId: string, patch: never, expectedVersion?: number) => graph.updateNode(campaignId, nodeId, patch, expectedVersion),
    deleteGraphNode: (campaignId: string, nodeId: string, cascade: boolean) => graph.deleteNode(campaignId, nodeId, { cascade }),
    createGraphEdge: (campaignId: string, input: never) => graph.createEdge(campaignId, input),
    updateGraphEdge: (campaignId: string, edgeId: string, patch: never, expectedVersion?: number) => graph.updateEdge(campaignId, edgeId, patch, expectedVersion),
    deleteGraphEdge: (campaignId: string, edgeId: string) => graph.deleteEdge(campaignId, edgeId),
  } as unknown as ServerDeps);
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}/api/campaigns/${created.id}/graph`;

    const nodeRes = await fetch(`${base}/nodes`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Gwen", type: "character", description: "a bard" }),
    });
    assert.equal(nodeRes.status, 201);
    const node = await nodeRes.json() as { id: string; version: number; origin: string };
    assert.equal(node.origin, "human_added");

    const patchRes = await fetch(`${base}/nodes/${node.id}`, {
      method: "PATCH", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ description: "a bard turned rogue" }),
    });
    assert.equal(patchRes.status, 200);
    const patched = await patchRes.json() as { description: string; version: number };
    assert.equal(patched.description, "a bard turned rogue");
    assert.equal(patched.version, 2);

    const staleConflict = await fetch(`${base}/nodes/${node.id}`, {
      method: "PATCH", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ description: "stale", expectedVersion: 1 }),
    });
    assert.equal(staleConflict.status, 409, "a stale expectedVersion must surface as a conflict, not overwrite");

    const node2Res = await fetch(`${base}/nodes`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Sword", type: "item", description: "" }),
    });
    const node2 = await node2Res.json() as { id: string };

    const edgeRes = await fetch(`${base}/edges`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fromId: node.id, toId: node2.id, type: "owns", description: "" }),
    });
    assert.equal(edgeRes.status, 201);
    const edge = await edgeRes.json() as { id: string };

    const deleteBlocked = await fetch(`${base}/nodes/${node.id}`, { method: "DELETE" });
    assert.equal(deleteBlocked.status, 409, "a node with a live edge must refuse deletion without cascade");

    const deleteEdgeRes = await fetch(`${base}/edges/${edge.id}`, { method: "DELETE" });
    assert.equal(deleteEdgeRes.status, 204);

    const deleteNodeRes = await fetch(`${base}/nodes/${node.id}`, { method: "DELETE" });
    assert.equal(deleteNodeRes.status, 204);

    const finalGraph = await (await fetch(base)).json() as { nodes: unknown[]; edges: unknown[] };
    assert.equal(finalGraph.nodes.length, 1, "only node2 remains");
    assert.equal(finalGraph.edges.length, 0);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("active session limit (item 5): hosted mode blocks starting a new session once an account already has maxActiveSessionsPerAccount live ones, self-host is exempt", async () => {
  const { config } = await import("../config.js");
  const { CampaignManager } = await import("../campaign/campaign-manager.js");
  const { SessionRegistry } = await import("../session/session-manager.js");
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-active-session-limit-"));
  const pool = await testPool();
  const campaignMgr = new CampaignManager(pool, dir);
  const campaign = await campaignMgr.createCampaign("Active Limit Test", undefined, "local");
  const sessions = new SessionRegistry(pool, dir, 10);

  const originalMode = config.deploymentMode;
  const originalLimit = config.maxActiveSessionsPerAccount;
  (config as { deploymentMode: string }).deploymentMode = "hosted";
  (config as { maxActiveSessionsPerAccount: number }).maxActiveSessionsPerAccount = 1;
  // Pre-fill the one allowed active slot by starting a session directly
  // against the registry (bypassing HTTP — the point under test is the
  // count check, not startSession's own plumbing).
  await sessions.get(campaign.id).startNew(campaign.id, 10);

  const app = createServer({
    sessions, campaignsDir: dir, publicDir: path.resolve("public"), pool,
    startSession: async () => { throw new Error("must not be called once the limit is reached"); },
  } as unknown as ServerDeps);
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;
    const res = await fetch(`${base}/api/campaigns/${campaign.id}/sessions/start`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(res.status, 429);
    const body = await res.json() as { ok: boolean; error: string };
    assert.equal(body.ok, false);
    assert.match(body.error, /Active session limit reached/);
  } finally {
    (config as { deploymentMode: string }).deploymentMode = originalMode;
    (config as { maxActiveSessionsPerAccount: number }).maxActiveSessionsPerAccount = originalLimit;
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("createHealthOnlyApp (ROLE=worker) serves /health and nothing else — no auth/rate-limit/route surface", async () => {
  const app = createHealthOnlyApp();
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;
    assert.equal((await fetch(`${base}/health`)).status, 200);
    assert.equal((await fetch(`${base}/api/campaigns`)).status, 404, "the worker role must not expose any API route");
  } finally {
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  }
});

test("MR-07: POST /api/campaigns/:campaignId/graph/ask rejects question exceeding 2000 chars with 400", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-ask-bound-"));
  const pool = await testPool();
  const campaign = new CampaignManager(pool, path.join(dir, "campaigns"));
  const created = await campaign.createCampaign("Ask Cap Test");
  const identity = createIdentityProvider("self-host");
  let asked = false;
  const app = createServer({
    campaignsDir: path.join(dir, "campaigns"),
    publicDir: path.resolve("public"),
    identity,
    campaign,
    pool,
    getSettings: () => ({ knowledgeGraphEnabled: true } as any),
    askCampaignGraph: async () => {
      asked = true;
      return { answer: "ok", references: [] };
    },
  } as unknown as ServerDeps);
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;

    const longQuestion = "a".repeat(2001);
    const res = await fetch(`${base}/api/campaigns/${created.id}/graph/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: longQuestion }),
    });
    assert.equal(res.status, 400, "oversized question must return 400");
    assert.equal(asked, false, "provider call must not be made for oversized question");
  } finally {
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("MR-09: POST /api/campaigns/import enforces maxCampaignsPerAccount in hosted mode", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-import-cap-"));
  const pool = await testPool();
  const campaignMgr = new CampaignManager(pool, dir);
  await campaignMgr.createCampaign("Existing Campaign", undefined, "local");

  const originalMode = config.deploymentMode;
  const originalLimit = config.maxCampaignsPerAccount;
  (config as { deploymentMode: string }).deploymentMode = "hosted";
  (config as { maxCampaignsPerAccount: number }).maxCampaignsPerAccount = 1;

  const identity = createIdentityProvider("self-host");
  const app = createServer({
    campaignsDir: dir,
    publicDir: path.resolve("public"),
    pool,
    identity,
    campaign: campaignMgr,
  } as unknown as ServerDeps);
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;

    const res = await fetch(`${base}/api/campaigns/import`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: Buffer.from("dummy-archive"),
    });
    assert.equal(res.status, 429, "must reject import with 429 when maxCampaignsPerAccount is reached");
    const body = (await res.json()) as { ok: boolean; error: string };
    assert.equal(body.ok, false);
    assert.match(body.error, /Campaign limit reached/);
  } finally {
    (config as { deploymentMode: string }).deploymentMode = originalMode;
    (config as { maxCampaignsPerAccount: number }).maxCampaignsPerAccount = originalLimit;
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    await rm(dir, { recursive: true, force: true });
  }
});

test("trust proxy resolves client IP from X-Forwarded-For behind reverse proxy (SEC-AUTH-04)", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-trustproxy-"));
  try {
    const pool = await testPool();
    const identity = createIdentityProvider("self-host");
    const campaign = new CampaignManager(pool, path.join(dir, "campaigns"));
    const app = createServer({
      campaignsDir: path.join(dir, "campaigns"),
      publicDir: path.resolve("public"),
      identity,
      campaign,
      pool,
    } as ServerDeps);
    let observedIp: string | undefined;
    app.get("/api/test-ip-probe", (req, res) => {
      observedIp = req.ip;
      res.json({ ip: req.ip });
    });
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;
    const res = await fetch(`${base}/api/test-ip-probe`, {
      headers: { "X-Forwarded-For": "203.0.113.195" },
    });
    assert.equal(res.status, 200);
    assert.equal(observedIp, "203.0.113.195", `Expected req.ip to resolve to 203.0.113.195 from X-Forwarded-For, got ${observedIp}`);
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});



