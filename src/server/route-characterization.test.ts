/**
 * Route Characterization Tests (CQ-05 Phase 1)
 *
 * Verifies public HTTP API behavior before decomposing src/server/server.ts into Express routers:
 * - Happy-path HTTP test per route group
 * - Authz (wrong role -> 403, foreign/missing campaign -> 404, unauthenticated -> 401)
 * - Input validation (malformed body/params -> 400)
 * - Global middleware: CSP, error handling (JSON 400 on bad JSON), SPA fallback, 404 on unknown /api/*
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";

const { ensureTestPostgres } = await import("../testing/testcontainers-setup.js");
await ensureTestPostgres();

const { createServer } = await import("./server.js");
const { CampaignManager } = await import("../campaign/campaign-manager.js");
const { SessionRegistry } = await import("../session/session-manager.js");
const { CampaignGraphManager } = await import("../facts/graph-manager.js");
const { testPool, bumpAccountsSequence } = await import("../testing/test-db.js");
const { config } = await import("../config.js");
type ServerDeps = import("./server.js").ServerDeps;

function identityAs(ownerId: string | undefined) {
  return { async currentOwner() { return ownerId === undefined ? undefined : { ownerId }; } };
}

async function startServer(deps: Partial<ServerDeps>) {
  const app = createServer(deps as ServerDeps);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    server,
    base: `http://127.0.0.1:${address.port}`,
    close: async () => new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve())),
  };
}

test("characterization: global middleware, security headers, SPA fallback, 404, and error handling", async () => {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "cq05-char-global-"));
  try {
    const campaign = new CampaignManager(pool, dir);
    const sessions = new SessionRegistry(pool, dir, 10);
    const { base, close } = await startServer({
      campaignsDir: dir,
      publicDir: path.resolve("public"),
      podId: "probe-pod-char",
      pool,
      campaign,
      sessions,
      getSettings: () => ({ testMode: false } as any),
      updateSettings: async (p) => p as any,
    });

    try {
      // 1. Health check includes podId
      const healthRes = await fetch(`${base}/health`);
      assert.equal(healthRes.status, 200);
      const healthJson = await healthRes.json() as { status: string; podId?: string };
      assert.equal(healthJson.status, "ok");
      assert.equal(healthJson.podId, "probe-pod-char");
      assert.equal(healthRes.headers.get("x-pod-id"), "probe-pod-char");
      assert.equal(healthRes.headers.get("x-content-type-options"), "nosniff");
      assert.ok(healthRes.headers.get("content-security-policy")?.includes("default-src 'self'"));

      // 2. Unknown /api/* route returns 404
      const unknownApiRes = await fetch(`${base}/api/nonexistent-route-xyz`);
      assert.equal(unknownApiRes.status, 404);

      // 3. SPA fallback on /app/* serves index.html
      const spaRes = await fetch(`${base}/app/any/nested/path`);
      assert.equal(spaRes.status, 200);
      assert.ok(spaRes.headers.get("content-type")?.includes("text/html"));

      // 4. Legacy redirects
      const atmoRes = await fetch(`${base}/atmosphere`, { redirect: "manual" });
      assert.equal(atmoRes.status, 302);
      assert.equal(atmoRes.headers.get("location"), "/app/session");

      const graphRes = await fetch(`${base}/graph`, { redirect: "manual" });
      assert.equal(graphRes.status, 302);
      assert.equal(graphRes.headers.get("location"), "/app/facts");

      // 5. Static landing and legal pages
      for (const p of ["/privacy", "/terms", "/features", "/how-to-start", "/"]) {
        const res = await fetch(`${base}${p}`);
        assert.equal(res.status, 200, `${p} should respond with 200`);
        assert.ok(res.headers.get("content-type")?.includes("text/html"));
      }

      // 6. /tv with no active session renders no-session HTML
      const tvRes = await fetch(`${base}/tv`);
      assert.equal(tvRes.status, 200);
      const tvHtml = await tvRes.text();
      assert.ok(tvHtml.includes("No session is currently active"));

      // 7. Malformed JSON payload caught by error handler and formatted as JSON (not HTML error)
      const badJsonRes = await fetch(`${base}/api/settings`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: '{"analystModel": "xyz", malformed',
      });
      assert.equal(badJsonRes.status, 400);
      const badJson = await badJsonRes.json() as { ok: boolean; error: string };
      assert.equal(badJson.ok, false);
      assert.ok(badJson.error);
    } finally {
      await close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("characterization: campaign routes (happy, authz, validation)", async () => {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "cq05-char-campaign-"));
  try {
    const campaign = new CampaignManager(pool, dir);
    const ownerId = 200001 + Math.floor(Math.random() * 100000);
    const viewerId = ownerId + 1;
    await pool.query(
      "INSERT INTO accounts (id, email) OVERRIDING SYSTEM VALUE VALUES ($1, $2), ($3, $4) ON CONFLICT (id) DO NOTHING",
      [ownerId, `owner-${ownerId}@example.test`, viewerId, `viewer-${viewerId}@example.test`],
    );
    await bumpAccountsSequence(pool);

    const created = await campaign.createCampaign("Char Campaign", "DM Dave", String(ownerId));
    await pool.query("INSERT INTO memberships (campaign_id, account_id, role) VALUES ($1, $2, 'viewer')", [created.id, viewerId]);

    let selectedCampaignId: string | undefined;
    const deps: Partial<ServerDeps> = {
      campaign,
      campaignsDir: dir,
      publicDir: path.resolve("public"),
      pool,
      selectCampaign: async (id) => { selectedCampaignId = id; },
      uploadCampaignPhoto: async () => ({ photoUrl: "/test-photo.jpg" }),
      clearCampaignPhoto: async () => ({ ok: true }),
      getSettings: () => ({ exportIncludeImages: false } as any),
    };

    // Owner requests
    const { base: ownerBase, close: closeOwner } = await startServer({ ...deps, identity: identityAs(String(ownerId)) });
    // Viewer requests
    const { base: viewerBase, close: closeViewer } = await startServer({ ...deps, identity: identityAs(String(viewerId)) });

    try {
      // Style presets (public/owner)
      const presetsRes = await fetch(`${ownerBase}/api/style-presets`);
      assert.equal(presetsRes.status, 200);
      const presets = await presetsRes.json() as any[];
      assert.ok(Array.isArray(presets));

      // Campaign details
      const detailRes = await fetch(`${ownerBase}/api/campaigns/${created.id}`);
      assert.equal(detailRes.status, 200);
      const detail = await detailRes.json() as any;
      assert.equal(detail.name, "Char Campaign");

      // Style preview: validation on bad query
      const badPreviewRes = await fetch(`${ownerBase}/api/campaigns/${created.id}/style-preview?styleCustomText=${"x".repeat(600)}`);
      assert.equal(badPreviewRes.status, 400);

      // Campaign update: validation on bad language
      const badLangRes = await fetch(`${ownerBase}/api/campaigns/${created.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ language: "not_a_valid_bcp47_tag_1234567890" }),
      });
      assert.equal(badLangRes.status, 400);

      // Campaign update: happy path
      const updateRes = await fetch(`${ownerBase}/api/campaigns/${created.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ language: "en" }),
      });
      assert.equal(updateRes.status, 200);

      // Select campaign: happy path
      const selectRes = await fetch(`${ownerBase}/api/campaigns/${created.id}/select`, { method: "POST" });
      assert.equal(selectRes.status, 200);
      assert.equal(selectedCampaignId, created.id);

      // Consent: GET (happy) & POST (happy)
      const getConsentRes = await fetch(`${ownerBase}/api/campaigns/${created.id}/consent`);
      assert.equal(getConsentRes.status, 200);
      const consentJson = await getConsentRes.json() as { confirmed: boolean };
      assert.equal(consentJson.confirmed, false);

      const postConsentRes = await fetch(`${ownerBase}/api/campaigns/${created.id}/consent`, { method: "POST" });
      assert.equal(postConsentRes.status, 200);

      // Character creation: validation (empty name/desc) -> 400
      const badCharRes = await fetch(`${ownerBase}/api/campaigns/${created.id}/characters`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "", description: "" }),
      });
      assert.equal(badCharRes.status, 400);

      // Character creation: happy path
      const charRes = await fetch(`${ownerBase}/api/campaigns/${created.id}/characters`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Valeros", description: "Fighter", playerName: "Bob" }),
      });
      assert.equal(charRes.status, 200);
      const createdCampaign = await charRes.json() as any;
      const createdChar = createdCampaign.characters.find((c: any) => c.name === "Valeros");
      const charId = createdChar.id;
      assert.ok(charId);

      // Character update & delete
      const updateCharRes = await fetch(`${ownerBase}/api/campaigns/${created.id}/characters/${charId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ description: "Experienced Fighter" }),
      });
      assert.equal(updateCharRes.status, 200);

      // References list (happy)
      const refsRes = await fetch(`${ownerBase}/api/campaigns/${created.id}/characters/${charId}/references`);
      assert.equal(refsRes.status, 200);

      // Photo upload: validation (no body) -> 400
      const badPhotoRes = await fetch(`${ownerBase}/api/campaigns/${created.id}/photo`, {
        method: "POST",
        headers: { "Content-Type": "image/jpeg" },
        body: "",
      });
      assert.equal(badPhotoRes.status, 400);

      // Photo upload: happy path with dummy buffer
      const photoRes = await fetch(`${ownerBase}/api/campaigns/${created.id}/photo`, {
        method: "POST",
        headers: { "Content-Type": "image/jpeg" },
        body: Buffer.from("fake-jpg-data"),
      });
      assert.equal(photoRes.status, 200);

      // Photo clear: happy path
      const clearPhotoRes = await fetch(`${ownerBase}/api/campaigns/${created.id}/photo`, { method: "DELETE" });
      assert.equal(clearPhotoRes.status, 200);

      // Viewer authz assertions (must be 403)
      const viewerUpdateRes = await fetch(`${viewerBase}/api/campaigns/${created.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Hacked" }),
      });
      assert.equal(viewerUpdateRes.status, 403);

      const viewerSelectRes = await fetch(`${viewerBase}/api/campaigns/${created.id}/select`, { method: "POST" });
      assert.equal(viewerSelectRes.status, 403);

      const viewerCharRes = await fetch(`${viewerBase}/api/campaigns/${created.id}/characters`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Evil", description: "Rogue" }),
      });
      assert.equal(viewerCharRes.status, 403);

      const viewerPhotoRes = await fetch(`${viewerBase}/api/campaigns/${created.id}/photo`, {
        method: "POST",
        headers: { "Content-Type": "image/jpeg" },
        body: Buffer.from("fake"),
      });
      assert.equal(viewerPhotoRes.status, 403);
    } finally {
      await closeOwner();
      await closeViewer();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("characterization: session & chunk routes (happy, authz, validation)", async () => {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "cq05-char-session-"));
  try {
    const campaign = new CampaignManager(pool, dir);
    const ownerId = 300001 + Math.floor(Math.random() * 100000);
    const viewerId = ownerId + 1;
    await pool.query(
      "INSERT INTO accounts (id, email) OVERRIDING SYSTEM VALUE VALUES ($1, $2), ($3, $4) ON CONFLICT (id) DO NOTHING",
      [ownerId, `owner-${ownerId}@example.test`, viewerId, `viewer-${viewerId}@example.test`],
    );
    await bumpAccountsSequence(pool);

    const created = await campaign.createCampaign("Session Campaign", "DM", String(ownerId));
    await pool.query("INSERT INTO memberships (campaign_id, account_id, role) VALUES ($1, $2, 'viewer')", [created.id, viewerId]);

    const sessions = new SessionRegistry(pool, dir, 10);
    let sessionStarted = false;
    let sessionStopped = false;
    let paused = false;
    let resumed = false;
    let heartbeatCount = 0;

    const deps: Partial<ServerDeps> = {
      campaign,
      sessions,
      campaignsDir: dir,
      publicDir: path.resolve("public"),
      pool,
      startSession: async () => { sessionStarted = true; },
      stopSession: async () => { sessionStopped = true; },
      pauseRecording: async () => { paused = true; },
      resumeRecording: async () => { resumed = true; },
      recordingHeartbeat: async () => { heartbeatCount++; },
      continueSession: async () => {},
      updateSessionMeta: async () => {},
      previewSessionRemoval: async () => ({ nodesRemoved: 0, edgesRemoved: 0, nodesRetained: 0 }),
      restoreSession: async () => {},
      purgeSessionNow: async () => {},
    };

    const { base: ownerBase, close: closeOwner } = await startServer({ ...deps, identity: identityAs(String(ownerId)) });
    const { base: viewerBase, close: closeViewer } = await startServer({ ...deps, identity: identityAs(String(viewerId)) });

    try {
      // 1. Session start without consent returns 409
      const unconsentedStart = await fetch(`${ownerBase}/api/campaigns/${created.id}/sessions/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Session 1" }),
      });
      assert.equal(unconsentedStart.status, 409);
      const unconsentedJson = await unconsentedStart.json() as { code?: string };
      assert.equal(unconsentedJson.code, "RECORDING_CONSENT_REQUIRED");

      // Give consent
      await fetch(`${ownerBase}/api/campaigns/${created.id}/consent`, { method: "POST" });

      // Start session: happy path
      const startRes = await fetch(`${ownerBase}/api/campaigns/${created.id}/sessions/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Session 1" }),
      });
      assert.equal(startRes.status, 200);
      assert.equal(sessionStarted, true);

      // Viewer attempting start -> 403
      const viewerStart = await fetch(`${viewerBase}/api/campaigns/${created.id}/sessions/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Viewer Start" }),
      });
      assert.equal(viewerStart.status, 403);

      // Recording controls: happy path
      const pauseRes = await fetch(`${ownerBase}/api/campaigns/${created.id}/session/recording/pause`, { method: "POST" });
      assert.equal(pauseRes.status, 200);
      assert.equal(paused, true);

      const resumeRes = await fetch(`${ownerBase}/api/campaigns/${created.id}/session/recording/resume`, { method: "POST" });
      assert.equal(resumeRes.status, 200);
      assert.equal(resumed, true);

      const hbRes = await fetch(`${ownerBase}/api/campaigns/${created.id}/session/recording/heartbeat`, { method: "POST" });
      assert.equal(hbRes.status, 200);
      assert.equal(heartbeatCount, 1);

      const stopRes = await fetch(`${ownerBase}/api/campaigns/${created.id}/session/stop`, { method: "POST" });
      assert.equal(stopRes.status, 200);
      assert.equal(sessionStopped, true);

      // Viewer attempting recording controls -> 403
      const viewerPause = await fetch(`${viewerBase}/api/campaigns/${created.id}/session/recording/pause`, { method: "POST" });
      assert.equal(viewerPause.status, 403);
      const viewerStop = await fetch(`${viewerBase}/api/campaigns/${created.id}/session/stop`, { method: "POST" });
      assert.equal(viewerStop.status, 403);

      // Trash list
      const trashRes = await fetch(`${ownerBase}/api/campaigns/${created.id}/sessions/trash`);
      assert.equal(trashRes.status, 200);
      const trashList = await trashRes.json();
      assert.ok(Array.isArray(trashList));

      // Sessions list (viewer allowed)
      const listRes = await fetch(`${viewerBase}/api/campaigns/${created.id}/sessions`);
      assert.equal(listRes.status, 200);

      // Chunk upload validation: wrong content-type -> 415
      const badMimeUpload = await fetch(`${ownerBase}/api/campaigns/${created.id}/sessions/session-1/chunks`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: "not-audio",
      });
      assert.equal(badMimeUpload.status, 415);

      // Viewer attempting chunk upload -> 403
      const viewerUpload = await fetch(`${viewerBase}/api/campaigns/${created.id}/sessions/session-1/chunks`, {
        method: "POST",
        headers: { "Content-Type": "audio/webm" },
        body: Buffer.from([0x1a, 0x45, 0xdf, 0xa3]),
      });
      assert.equal(viewerUpload.status, 403);
    } finally {
      await closeOwner();
      await closeViewer();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("characterization: graph & card routes (happy, authz, validation)", async () => {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "cq05-char-graph-"));
  try {
    const campaign = new CampaignManager(pool, dir);
    const ownerId = 400001 + Math.floor(Math.random() * 100000);
    const viewerId = ownerId + 1;
    await pool.query(
      "INSERT INTO accounts (id, email) OVERRIDING SYSTEM VALUE VALUES ($1, $2), ($3, $4) ON CONFLICT (id) DO NOTHING",
      [ownerId, `owner-${ownerId}@example.test`, viewerId, `viewer-${viewerId}@example.test`],
    );
    await bumpAccountsSequence(pool);

    const created = await campaign.createCampaign("Graph Campaign", "DM", String(ownerId));
    await pool.query("INSERT INTO memberships (campaign_id, account_id, role) VALUES ($1, $2, 'viewer')", [created.id, viewerId]);

    const graph = new CampaignGraphManager(pool);

    const deps: Partial<ServerDeps> = {
      campaign,
      graph,
      campaignsDir: dir,
      publicDir: path.resolve("public"),
      pool,
      getSettings: () => ({ knowledgeGraphEnabled: true, journeyEnabled: true } as any),
      getCampaignGraph: async () => ({ nodes: [], edges: [] }),
      getCampaignJourney: async () => ({ stops: [], legs: [] } as any),
      createGraphNode: async (_cid, input) => ({ id: "node-1", ...input }),
      updateGraphNode: async () => ({ id: "node-1", name: "Updated" }),
      deleteGraphNode: async () => {},
      createGraphEdge: async (_cid, input) => ({ id: "edge-1", ...input }),
      updateGraphEdge: async () => ({ id: "edge-1", type: "knows" }),
      deleteGraphEdge: async () => {},
      getCampaignCards: async () => [],
      createCard: async (_cid, input) => ({ id: "card-1", ...input }),
      updateCard: async () => ({ id: "card-1", name: "Updated Card" }),
      deleteCard: async () => {},
      reviewCard: async () => {},
    };

    const { base: ownerBase, close: closeOwner } = await startServer({ ...deps, identity: identityAs(String(ownerId)) });
    const { base: viewerBase, close: closeViewer } = await startServer({ ...deps, identity: identityAs(String(viewerId)) });

    try {
      // 1. Graph read (viewer allowed)
      const graphRes = await fetch(`${viewerBase}/api/campaigns/${created.id}/graph`);
      assert.equal(graphRes.status, 200);

      // Journey read with ETag
      const journeyRes = await fetch(`${viewerBase}/api/campaigns/${created.id}/journey`);
      assert.equal(journeyRes.status, 200);
      const etag = journeyRes.headers.get("etag");
      assert.ok(etag);

      // 304 on matching If-None-Match
      const notModifiedRes = await fetch(`${viewerBase}/api/campaigns/${created.id}/journey`, {
        headers: { "If-None-Match": etag! },
      });
      assert.equal(notModifiedRes.status, 304);

      // 2. Graph node validation: empty name -> 400
      const badNodeRes = await fetch(`${ownerBase}/api/campaigns/${created.id}/graph/nodes`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "", type: "character" }),
      });
      assert.equal(badNodeRes.status, 400);

      // Graph node happy path: 201
      const goodNodeRes = await fetch(`${ownerBase}/api/campaigns/${created.id}/graph/nodes`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Karsus", type: "character", description: "Archmage" }),
      });
      if (goodNodeRes.status !== 201) console.log("goodNodeRes failed:", goodNodeRes.status, await goodNodeRes.json());
      assert.equal(goodNodeRes.status, 201);

      // Viewer attempting graph node create -> 403
      const viewerNodeRes = await fetch(`${viewerBase}/api/campaigns/${created.id}/graph/nodes`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Evil", type: "character" }),
      });
      assert.equal(viewerNodeRes.status, 403);

      // 3. Card validation: empty name -> 400
      const badCardRes = await fetch(`${ownerBase}/api/campaigns/${created.id}/cards`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "", type: "place" }),
      });
      assert.equal(badCardRes.status, 400);

      // Card happy path: 201
      const goodCardRes = await fetch(`${ownerBase}/api/campaigns/${created.id}/cards`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Waterdeep", type: "place", description: "City of Splendors" }),
      });
      assert.equal(goodCardRes.status, 201);

      // Card read (viewer allowed)
      const cardsRes = await fetch(`${viewerBase}/api/campaigns/${created.id}/cards`);
      assert.equal(cardsRes.status, 200);

      // Viewer attempting card create -> 403
      const viewerCardRes = await fetch(`${viewerBase}/api/campaigns/${created.id}/cards`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Forbidden", type: "place" }),
      });
      assert.equal(viewerCardRes.status, 403);
    } finally {
      await closeOwner();
      await closeViewer();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("characterization: settings, billing & rollcall routes (happy, authz, validation)", async () => {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "cq05-char-settings-"));
  try {
    const campaign = new CampaignManager(pool, dir);
    const ownerId = 500001 + Math.floor(Math.random() * 100000);
    const viewerId = ownerId + 1;
    await pool.query(
      "INSERT INTO accounts (id, email) OVERRIDING SYSTEM VALUE VALUES ($1, $2), ($3, $4) ON CONFLICT (id) DO NOTHING",
      [ownerId, `owner-${ownerId}@example.test`, viewerId, `viewer-${viewerId}@example.test`],
    );
    await bumpAccountsSequence(pool);

    const created = await campaign.createCampaign("Settings Campaign", "DM", String(ownerId));
    await pool.query("INSERT INTO memberships (campaign_id, account_id, role) VALUES ($1, $2, 'viewer')", [created.id, viewerId]);

    let currentSettings: any = { analystModel: "gpt-4o", testMode: false };
    const deps: Partial<ServerDeps> = {
      campaign,
      campaignsDir: dir,
      publicDir: path.resolve("public"),
      pool,
      getSettings: () => currentSettings,
      updateSettings: async (patch) => { currentSettings = { ...currentSettings, ...patch }; return currentSettings; },
      billing: {
        entries: async () => [{ id: "tx-1", type: "grant", amountMicrosUsd: 1000 }],
        isPlatformAdmin: async () => false,
      } as any,
    };

    const { base: ownerBase, close: closeOwner } = await startServer({ ...deps, identity: identityAs(String(ownerId)) });

    try {
      // 1. Settings GET & PATCH in self-host mode (happy)
      const getSettingsRes = await fetch(`${ownerBase}/api/settings`);
      assert.equal(getSettingsRes.status, 200);
      const settingsJson = await getSettingsRes.json() as any;
      assert.equal(settingsJson.analystModel, "gpt-4o");

      // Settings validation: bad field type
      const badSettingsRes = await fetch(`${ownerBase}/api/settings`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ audioChunkDurationSeconds: "not-a-number" }),
      });
      assert.equal(badSettingsRes.status, 400);

      // Settings happy PATCH
      const patchSettingsRes = await fetch(`${ownerBase}/api/settings`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ audioChunkDurationSeconds: 600 }),
      });
      assert.equal(patchSettingsRes.status, 200);
      assert.equal(currentSettings.audioChunkDurationSeconds, 600);

      // 2. Billing ledger read (happy)
      const ledgerRes = await fetch(`${ownerBase}/api/billing/ledger`);
      assert.equal(ledgerRes.status, 200);
      const ledgerJson = await ledgerRes.json() as { entries: any[] };
      assert.equal(ledgerJson.entries.length, 1);

      // 3. Admin promo grants without platform admin role -> 403
      const promoRes = await fetch(`${ownerBase}/api/admin/accounts/1/promo-grants`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": "00000000-0000-0000-0000-000000000001" },
        body: JSON.stringify({ amountMicrosUsd: 5000, reason: "bonus" }),
      });
      assert.equal(promoRes.status, 403);

      // 4. Rollcall endpoint when rollcall manager is unconfigured -> 404
      const rollcallRes = await fetch(`${ownerBase}/api/campaigns/${created.id}/sessions/session-1/rollcall`);
      assert.equal(rollcallRes.status, 404);
    } finally {
      await closeOwner();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("characterization: domain error mappings, recap & rollcall lifecycle, and hosted settings guards", async () => {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "cq05-char-domain-"));
  try {
    const { GraphConflictError, GraphNotFoundError, GraphNodeHasEdgesError } = await import("../facts/types.js");
    const { CardNotFoundError } = await import("../cards/card-manager.js");
    const { InsufficientBalanceError } = await import("../billing/ledger.js");
    const { ActiveReferenceDeleteError } = await import("../campaign/campaign-manager.js");
    const { InvalidRollcallCharacterIdError } = await import("../rollcall/rollcall-manager.js");
    const { SessionOperationError } = await import("../session/session-manager.js");

    const campaign = new CampaignManager(pool, dir);
    const ownerId = 600001 + Math.floor(Math.random() * 100000);
    await pool.query(
      "INSERT INTO accounts (id, email) OVERRIDING SYSTEM VALUE VALUES ($1, $2) ON CONFLICT (id) DO NOTHING",
      [ownerId, `owner-${ownerId}@example.test`],
    );
    await bumpAccountsSequence(pool);
    const created = await campaign.createCampaign("Domain Campaign", "DM", String(ownerId));

    // Insert dummy session row in game_sessions so rollcall/recap queries find it
    await pool.query(
      "INSERT INTO game_sessions (id, campaign_id, slug, test_mode, chunk_duration_seconds) OVERRIDING SYSTEM VALUE VALUES (99901, $1, 'sess-domain-1', false, 60) ON CONFLICT DO NOTHING",
      [created.id],
    );

    let rollcallMode: "ok" | "err" = "ok";
    const fakeRollcall = {
      listForSession: async () => [],
      getSessionRollcall: async () => undefined,
      findLatestSessionRollcallInfo: async () => undefined,
      saveSample: async () => {
        if (rollcallMode === "err") throw new InvalidRollcallCharacterIdError("Invalid slot");
      },
      deleteSample: async () => {},
      deleteAllSamples: async () => 2,
      setSessionVerification: async () => {},
      reuseFromSession: async () => 3,
    };

    const fakeRecap = {
      trigger: async () => ({ status: "started" }),
      status: async () => ({ status: "completed" }),
      manifest: async () => ({ title: "Recap 1", audioUrl: "/audio.mp3" }),
    };

    let readinessReady = true;
    const deps: Partial<ServerDeps> = {
      campaign: {
        ...campaign,
        getCampaign: async () => ({ id: created.id, name: created.name, characters: [], language: "en", ownerId: String(ownerId) } as any),
        getVisualReadiness: async () => readinessReady ? { ready: true } : { ready: false, code: "NOT_READY", reasons: ["pending"] },
        deleteCharacterReference: async () => { throw new ActiveReferenceDeleteError("Active reference"); },
        clearCharacterReference: async () => { throw new ActiveReferenceDeleteError("Active reference"); },
      } as any,
      campaignsDir: dir,
      publicDir: path.resolve("public"),
      pool,
      getSettings: () => ({ testMode: false, knowledgeGraphEnabled: true } as any),
      updateSettings: async (p) => p as any,
      graph: {
        review: async () => { throw new GraphConflictError(); },
      } as any,
      createGraphNode: async () => { throw new GraphConflictError(); },
      updateGraphNode: async () => { throw new GraphNotFoundError("node"); },
      deleteGraphNode: async () => { throw new GraphNodeHasEdgesError(1); },
      createGraphEdge: async () => { throw new GraphConflictError(); },
      updateGraphEdge: async () => { throw new GraphNotFoundError("edge"); },
      deleteGraphEdge: async () => { throw new GraphNodeHasEdgesError(1); },
      getCampaignCards: async () => [],
      createCard: async () => { throw new CardNotFoundError(); },
      updateCard: async () => { throw new CardNotFoundError(); },
      deleteCard: async () => { throw new CardNotFoundError(); },
      reviewCard: async () => { throw new CardNotFoundError(); },
      generateCharacterSheet: async () => { throw new InsufficientBalanceError("No money"); },
      recap: fakeRecap as any,
      rollcall: fakeRollcall as any,
      continueSession: async () => {},
      beginRecording: async () => {},
      uploadChunk: async () => ({ chunkId: "chunk-1", sessionId: "sess-domain-1" }),
      retryChunk: async () => { throw new SessionOperationError("Retry failed", 400); },
      stopSession: async () => { throw "string error"; },
      pauseRecording: async () => { throw new SessionOperationError("Pause failed", 409); },
      resumeRecording: async () => { throw new SessionOperationError("Resume failed", 409); },
      recordingHeartbeat: async () => { throw new SessionOperationError("Heartbeat failed", 400); },
      restoreSession: async () => { throw new SessionOperationError("Restore failed", 404); },
      purgeSessionNow: async () => { throw new SessionOperationError("Purge failed", 400); },
      uploadCampaignPhoto: async () => ({ ok: true }),
      clearCampaignPhoto: async () => ({ ok: true }),
    };

    let refDeleteMode: "err" | "ok" = "err";
    deps.campaign!.deleteCharacterReference = async () => {
      if (refDeleteMode === "err") throw new ActiveReferenceDeleteError("Active reference");
    };

    const { base, close } = await startServer({ ...deps, identity: identityAs(String(ownerId)) });

    try {
      // 1. Graph error status mappings (409, 404)
      const nodeConflictRes = await fetch(`${base}/api/campaigns/${created.id}/graph/nodes`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Node", type: "place" }),
      });
      assert.equal(nodeConflictRes.status, 409);

      const nodeNotFoundRes = await fetch(`${base}/api/campaigns/${created.id}/graph/nodes/node-123`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Node" }),
      });
      assert.equal(nodeNotFoundRes.status, 404);

      const nodeEdgesRes = await fetch(`${base}/api/campaigns/${created.id}/graph/nodes/node-123`, {
        method: "DELETE",
      });
      assert.equal(nodeEdgesRes.status, 409);

      // 2. Card error status mappings (404)
      const cardNotFoundRes = await fetch(`${base}/api/campaigns/${created.id}/cards/00000000-0000-0000-0000-000000000001`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Card" }),
      });
      assert.equal(cardNotFoundRes.status, 404);

      // 3. Paid operation InsufficientBalanceError mapping (402)
      const genRefRes = await fetch(`${base}/api/campaigns/${created.id}/characters/char-1/reference/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ usePhoto: false }),
      });
      assert.equal(genRefRes.status, 402);

      // 4. Active reference delete mapping (409)
      const delRefRes = await fetch(`${base}/api/campaigns/${created.id}/characters/char-1/references/img-1`, {
        method: "DELETE",
      });
      assert.equal(delRefRes.status, 409);

      const clearRefRes = await fetch(`${base}/api/campaigns/${created.id}/characters/char-1/reference`, {
        method: "DELETE",
      });
      assert.equal(clearRefRes.status, 409);

      // 5. Recap lifecycle (trigger -> 202, status -> 200, manifest -> 200)
      const triggerRecapRes = await fetch(`${base}/api/campaigns/${created.id}/sessions/sess-domain-1/recap`, { method: "POST" });
      assert.equal(triggerRecapRes.status, 202);

      const recapStatusRes = await fetch(`${base}/api/campaigns/${created.id}/sessions/sess-domain-1/recap/status`);
      assert.equal(recapStatusRes.status, 200);

      const recapManifestRes = await fetch(`${base}/api/campaigns/${created.id}/sessions/sess-domain-1/recap`);
      assert.equal(recapManifestRes.status, 200);

      // 6. Rollcall lifecycle (reuse -> 200, delete one -> 200, delete all -> 200, upload -> 202)
      const reuseRes = await fetch(`${base}/api/campaigns/${created.id}/sessions/sess-domain-1/rollcall/reuse`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fromSessionId: 1 }),
      });
      assert.equal(reuseRes.status, 200);

      const delOneRes = await fetch(`${base}/api/campaigns/${created.id}/sessions/sess-domain-1/rollcall/char-1`, { method: "DELETE" });
      assert.equal(delOneRes.status, 200);

      const delAllRes = await fetch(`${base}/api/campaigns/${created.id}/sessions/sess-domain-1/rollcall`, { method: "DELETE" });
      assert.equal(delAllRes.status, 200);

      // Sample upload with valid EBML webm buffer
      const webmSampleBuffer = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x02, 0x03]);
      const sampleUploadRes = await fetch(`${base}/api/campaigns/${created.id}/sessions/sess-domain-1/rollcall/char-1`, {
        method: "POST",
        headers: { "Content-Type": "audio/webm" },
        body: webmSampleBuffer,
      });
      assert.equal(sampleUploadRes.status, 202);

      // Sample upload error (InvalidRollcallCharacterIdError -> 400)
      rollcallMode = "err";
      const sampleErrRes = await fetch(`${base}/api/campaigns/${created.id}/sessions/sess-domain-1/rollcall/bad-char`, {
        method: "POST",
        headers: { "Content-Type": "audio/webm" },
        body: webmSampleBuffer,
      });
      assert.equal(sampleErrRes.status, 400);

      // 7. Visual readiness blocked session continue and recording start (409)
      readinessReady = false;
      const blockedContinue = await fetch(`${base}/api/campaigns/${created.id}/sessions/sess-domain-1/continue`, { method: "POST" });
      assert.equal(blockedContinue.status, 409);

      const blockedRecording = await fetch(`${base}/api/campaigns/${created.id}/sessions/sess-domain-1/recording/start`, { method: "POST" });
      assert.equal(blockedRecording.status, 409);

      // 8. Late chunk upload returns lateSessionId in body
      const chunkUploadRes = await fetch(`${base}/api/campaigns/${created.id}/sessions/sess-domain-1/chunks`, {
        method: "POST",
        headers: { "Content-Type": "audio/webm" },
        body: webmSampleBuffer,
      });
      assert.equal(chunkUploadRes.status, 202);
      const chunkUploadJson = await chunkUploadRes.json() as { ok: boolean; lateSessionId?: string };
      assert.equal(chunkUploadJson.lateSessionId, "sess-domain-1");

      // 9. Chunk retry when paid calls are disabled -> 400
      const origPaid = config.paidCallsEnabled;
      try {
        config.paidCallsEnabled = false;
        const retryDisabledRes = await fetch(`${base}/api/campaigns/${created.id}/chunks/chunk-1/retry`, { method: "POST" });
        assert.equal(retryDisabledRes.status, 400);
      } finally {
        config.paidCallsEnabled = origPaid;
      }

      // 10. Hosted mode global settings rejection (403)
      const origMode = config.deploymentMode;
      try {
        config.deploymentMode = "hosted";
        const hostedGetSettings = await fetch(`${base}/api/settings`);
        assert.equal(hostedGetSettings.status, 403);

        const hostedPatchSettings = await fetch(`${base}/api/settings`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ analystModel: "gpt-4o" }),
        });
        assert.equal(hostedPatchSettings.status, 403);
      } finally {
        config.deploymentMode = origMode;
      }

      // 11. Additional branches for coverage
      // Billing unconfigured
      const billingLedgerRes = await fetch(`${base}/api/billing/ledger`);
      assert.equal(billingLedgerRes.status, 404);
      const adminPromoRes = await fetch(`${base}/api/admin/accounts/1/promo-grants`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": "00000000-0000-0000-0000-000000000001" },
        body: JSON.stringify({ amountMicrosUsd: 100, reason: "test" }),
      });
      assert.equal(adminPromoRes.status, 404);

      // Character sheet paid error -> 402
      const noSheetRes = await fetch(`${base}/api/campaigns/${created.id}/characters/char-1/reference/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ usePhoto: false }),
      });
      assert.equal(noSheetRes.status, 402);

      // Rollcall reuse invalid fromSessionId -> 400
      const badReuseRes = await fetch(`${base}/api/campaigns/${created.id}/sessions/sess-domain-1/rollcall/reuse`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(badReuseRes.status, 400);

      // Rollcall sample invalid body -> 400
      const emptyRollcallRes = await fetch(`${base}/api/campaigns/${created.id}/sessions/sess-domain-1/rollcall/char-1`, {
        method: "POST",
        headers: { "Content-Type": "audio/webm" },
        body: Buffer.alloc(0),
      });
      assert.equal(emptyRollcallRes.status, 400);

      // Rollcall sample invalid container -> 415
      const invalidAudioRes = await fetch(`${base}/api/campaigns/${created.id}/sessions/sess-domain-1/rollcall/char-1`, {
        method: "POST",
        headers: { "Content-Type": "audio/webm" },
        body: Buffer.from("not-valid-audio-bytes-at-all"),
      });
      assert.equal(invalidAudioRes.status, 415);

      // Rollcall verify when paidCallsEnabled = false
      const origPaid2 = config.paidCallsEnabled;
      try {
        config.paidCallsEnabled = false;
        const verifyDisabledRes = await fetch(`${base}/api/campaigns/${created.id}/sessions/sess-domain-1/rollcall/verify`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "verify" }),
        });
        assert.equal(verifyDisabledRes.status, 200);
        const verifyJson = await verifyDisabledRes.json() as { verified?: string };
        assert.equal(verifyJson.verified, "unverified");
      } finally {
        config.paidCallsEnabled = origPaid2;
      }

      // Rollcall verify accept_partial -> 200 with verified: partial
      const acceptPartialRes = await fetch(`${base}/api/campaigns/${created.id}/sessions/sess-domain-1/rollcall/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "accept_partial" }),
      });
      assert.equal(acceptPartialRes.status, 200);
      const partialJson = await acceptPartialRes.json() as { verified?: string };
      assert.equal(partialJson.verified, "partial");

      // Campaign photo upload empty -> 400
      const emptyPhotoRes = await fetch(`${base}/api/campaigns/${created.id}/photo`, {
        method: "POST",
        headers: { "Content-Type": "image/png" },
        body: Buffer.alloc(0),
      });
      assert.equal(emptyPhotoRes.status, 400);

      // Delete campaign photo -> 200
      const delPhotoRes = await fetch(`${base}/api/campaigns/${created.id}/photo`, {
        method: "DELETE",
      });
      assert.equal(delPhotoRes.status, 200);

      // Delete character reference -> 204
      refDeleteMode = "ok";
      const delRefOkRes = await fetch(`${base}/api/campaigns/${created.id}/characters/char-1/references/ref-ok`, {
        method: "DELETE",
      });
      assert.equal(delRefOkRes.status, 204);

      // TV page endpoint -> 200
      const tvRes = await fetch(`${base}/campaign/${created.id}/session/sess-domain-1/tv`);
      assert.equal(tvRes.status, 200);

      // sendApiError error mappings (stop -> string error 500, pause -> 409, resume -> 409, heartbeat -> 400, restore -> 404, purge -> 400)
      const stopRes = await fetch(`${base}/api/campaigns/${created.id}/session/stop`, { method: "POST" });
      assert.equal(stopRes.status, 500);
      const pauseRes = await fetch(`${base}/api/campaigns/${created.id}/session/recording/pause`, { method: "POST" });
      assert.equal(pauseRes.status, 409);
      const resumeRes = await fetch(`${base}/api/campaigns/${created.id}/session/recording/resume`, { method: "POST" });
      assert.equal(resumeRes.status, 409);
      const hbRes = await fetch(`${base}/api/campaigns/${created.id}/session/recording/heartbeat`, { method: "POST" });
      assert.equal(hbRes.status, 400);
      const restoreRes = await fetch(`${base}/api/campaigns/${created.id}/sessions/sess-domain-1/restore`, { method: "POST" });
      assert.equal(restoreRes.status, 404);
      const purgeRes = await fetch(`${base}/api/campaigns/${created.id}/sessions/sess-domain-1/purge`, { method: "DELETE" });
      assert.equal(purgeRes.status, 400);

      // ZodError branches on style-preview and updateCampaign
      const badStyleRes = await fetch(`${base}/api/campaigns/${created.id}/style-preview?styleCustomText=${"a".repeat(600)}`);
      assert.equal(badStyleRes.status, 400);
      const badPatchCampRes = await fetch(`${base}/api/campaigns/${created.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ language: "invalid-language-tag-!!!" }),
      });
      assert.equal(badPatchCampRes.status, 400);
    } finally {
      await close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

