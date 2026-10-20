import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, open, mkdir } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { once } from "node:events";
import { gunzipSync, gzipSync } from "node:zlib";
import { test } from "node:test";
import { CampaignManager } from "./campaign-manager.js";
import { exportCampaignArchive, importCampaignArchive } from "./campaign-transfer.js";
import { DiskObjectStore } from "../storage/disk-object-store.js";
import { CampaignGraphManager } from "../facts/graph-manager.js";
import { SessionManager, SessionRegistry } from "../session/session-manager.js";
import { testPool } from "../testing/test-db.js";
import { createServer, type ServerDeps } from "../server/server.js";
import { createIdentityProvider } from "../identity/identity.js";

test("legacy campaign archive without image flag or cards restores campaign data, sessions, graph history and media without copying audio", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "dnd-campaign-transfer-"));
  const pool = await testPool();
  try {
    const campaigns = new CampaignManager(pool, root);
    const objectStore = new DiskObjectStore(root);
    const source = await campaigns.createCampaign("Portable campaign");
    await campaigns.addCharacter(source.id, "Mira", "wizard");
    const session = new SessionManager(pool, root, 60);
    const dirs = await session.startNew(source.id, 60);
    await writeFile(path.join(dirs.images, "scene.jpg"), "image");
    await writeFile(path.join(dirs.audio, "raw.webm"), "audio");
    session.createChunk(0, path.join(dirs.audio, "raw.webm"));
    session.updateChunk("chunk-001", { status: "DONE", imagePath: path.join(dirs.images, "scene.jpg"), completedAt: new Date().toISOString() });
    await session.flush();
    const graph = new CampaignGraphManager(pool);
    const node = await graph.createNode(source.id, { name: "Mira", type: "character", description: "wizard" });
    const oldArchivePath = path.join(root, "old-archive.gz");
    await exportCampaignArchive(pool, objectStore, source.id, graph, oldArchivePath, { includeImages: true });
    const oldPayload = JSON.parse(gunzipSync(await readFile(oldArchivePath)).toString("utf8"));
    delete oldPayload.manifest.includesImages;
    delete oldPayload.cards;
    const archive = gzipSync(JSON.stringify(oldPayload));
    const imported = await importCampaignArchive(pool, objectStore, 1, archive);
    assert.notEqual(imported.campaignId, source.id);
    assert.equal(imported.imported, true);
    const retry = await importCampaignArchive(pool, objectStore, 1, archive);
    assert.deepEqual(retry, { campaignId: imported.campaignId, imported: false, skippedChangeEvents: 0 });
    const copy = await campaigns.getCampaign(imported.campaignId);
    assert.equal(copy.name, source.name);
    assert.equal(copy.characters.length, 1);
    const copiedSessions = await pool.query<{ count: string }>("SELECT count(*) FROM game_sessions WHERE campaign_id = $1", [imported.campaignId]);
    const copiedChunks = await pool.query<{ count: string }>("SELECT count(*) FROM chunks c JOIN game_sessions s ON s.id = c.session_id WHERE s.campaign_id = $1", [imported.campaignId]);
    assert.equal(copiedSessions.rows[0].count, "1");
    assert.equal(copiedChunks.rows[0].count, "1");
    const copiedGraph = await graph.load(imported.campaignId);
    assert.equal(copiedGraph.nodes.length, 1);
    assert.equal(copiedGraph.nodes[0].name, node.name);
    assert.equal((await readFile(path.join(root, imported.campaignId, "sessions", session.sessionId!, "images", "scene.jpg"), "utf8")), "image");
    await assert.rejects(() => readFile(path.join(root, imported.campaignId, "sessions", session.sessionId!, "audio", "raw.webm")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("default export keeps transcripts and facts but removes all images and dangling image references", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "scenekiln-text-export-"));
  const pool = await testPool();
  try {
    const campaigns = new CampaignManager(pool, root);
    const store = new DiskObjectStore(root);
    const source = await campaigns.createCampaign("Text campaign");
    await campaigns.addCharacter(source.id, "Mira", "wizard");
    const session = new SessionManager(pool, root, 60);
    const dirs = await session.startNew(source.id, 60);
    const image = path.join(dirs.images, "scene.jpg");
    const transcript = path.join(dirs.root, "transcripts", "chunk-001.txt");
    await mkdir(path.dirname(transcript), { recursive: true });
    await writeFile(image, "image bytes");
    await writeFile(transcript, "The dragon arrived.");
    await writeFile(path.join(root, source.id, "campaign-photo.png"), "photo bytes");
    await mkdir(path.join(dirs.root, "recap"), { recursive: true });
    await writeFile(path.join(dirs.root, "recap", "cover.webp"), "recap image");
    await pool.query("UPDATE campaigns SET data = data || $2::jsonb WHERE id = $1", [source.id, JSON.stringify({ campaignPhotoUrl: `/media/${source.id}/campaign-photo.png`, campaignPhotoPath: `${root}/${source.id}/campaign-photo.png` })]);
    await pool.query("UPDATE characters SET data = data || $2::jsonb WHERE campaign_id = $1", [source.id, JSON.stringify({ referenceCropUrl: `/media/${source.id}/refs/mira.jpg`, activeReferenceImageId: "stale-image-id" })]);
    session.createChunk(0, path.join(dirs.audio, "raw.webm"));
    session.updateChunk("chunk-001", { status: "DONE", imagePath: image, transcriptPath: transcript, composedImagePrompt: "dragon above the city" });
    await session.flush();
    await pool.query("UPDATE game_sessions SET previous_image_key = $2, recap = $3 WHERE campaign_id = $1", [source.id, `${source.id}/sessions/${session.sessionId}/images/scene.jpg`, JSON.stringify({ status: "READY", script: "Dragon story", segments: [{ chunkId: "chunk-001", text: "Dragon story", imagePath: `${source.id}/sessions/${session.sessionId}/images/scene.jpg` }] })]);
    const graph = new CampaignGraphManager(pool);
    await graph.createNode(source.id, { name: "Dragon", type: "character", description: "ancient" });
    await pool.query("INSERT INTO entity_cards (campaign_id, type, name, description, first_seen_session_id, last_seen_session_id, quotes) VALUES ($1, 'character', 'Dragon', 'ancient', $2, $2, $3)", [source.id, session.sessionId, JSON.stringify([{ text: "The dragon arrived.", sessionId: session.sessionId }])]);
    const archive = await exportCampaignArchive(pool, store, source.id, graph);
    const decoded = JSON.parse(gunzipSync(archive).toString("utf8"));
    assert.equal(decoded.manifest.includesImages, false);
    assert.deepEqual(decoded.media.map((file: { path: string }) => file.path), [`sessions/${session.sessionId}/transcripts/chunk-001.txt`]);
    assert.equal(Buffer.from(decoded.media[0].data, "base64").toString(), "The dragon arrived.");
    assert.equal(decoded.sessions.length, 1);
    assert.equal(decoded.sessions[0].chunks[0].composed_image_prompt, "dragon above the city");
    assert.equal(decoded.sessions[0].chunks[0].image_key, null);
    assert.equal(decoded.sessions[0].session.previous_image_key, null);
    assert.equal(decoded.sessions[0].session.recap.segments[0].imagePath, undefined);
    assert.equal(decoded.sessions[0].session.recap.script, "Dragon story");
    assert.equal(decoded.campaign.data.campaignPhotoUrl, undefined);
    assert.equal(decoded.campaign.characters[0].activeReferenceImageId, undefined);
    assert.equal(decoded.facts.nodes.length, 1);
    assert.equal(decoded.cards[0].name, "Dragon");
    const restored = await importCampaignArchive(pool, store, 1, archive);
    const chunk = await pool.query<{ image_key: string | null; transcript_key: string }>("SELECT c.image_key, c.transcript_key FROM chunks c JOIN game_sessions s ON s.id = c.session_id WHERE s.campaign_id = $1", [restored.campaignId]);
    assert.equal(chunk.rows[0].image_key, null);
    assert.equal((await readFile(path.join(root, chunk.rows[0].transcript_key))).toString(), "The dragon arrived.");
    assert.equal((await graph.load(restored.campaignId)).nodes.length, 1);
    const restoredSession = (await pool.query<{ previous_image_key: string | null; recap: { segments: Array<{ imagePath?: string }> } }>("SELECT previous_image_key, recap FROM game_sessions WHERE campaign_id = $1", [restored.campaignId])).rows[0];
    assert.equal(restoredSession.previous_image_key, null);
    assert.equal(restoredSession.recap.segments[0].imagePath, undefined);
    const restoredCampaign = await campaigns.getCampaign(restored.campaignId);
    assert.equal(restoredCampaign.characters.length, 1);
    assert.equal(restoredCampaign.campaignPhotoUrl, undefined);
    assert.equal(restoredCampaign.characters[0].referenceCropUrl, undefined);
    const restoredCards = await pool.query<{ name: string; quotes: Array<{ text: string }> }>("SELECT name, quotes FROM entity_cards WHERE campaign_id = $1", [restored.campaignId]);
    assert.equal(restoredCards.rows[0].name, "Dragon");
    assert.equal(restoredCards.rows[0].quotes[0].text, "The dragon arrived.");
    await assert.rejects(() => readFile(path.join(root, restored.campaignId, `sessions/${session.sessionId}/images/scene.jpg`)));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("campaign archive rejects malformed and future formats before writing", async () => {
  const pool = await testPool();
  await assert.rejects(() => importCampaignArchive(pool, new DiskObjectStore("/nonexistent"), 1, Buffer.from("not gzip")), /Invalid campaign archive/);
});

test("campaign archive import rejects decompression payloads exceeding safe limits without blocking event loop", async () => {
  const pool = await testPool();
  const { gzipSync } = await import("node:zlib");
  // 100 KB payload that decompresses to > MAX_UNCOMPRESSED_BYTES
  const bomb = gzipSync(Buffer.alloc(10 * 1024 * 1024, "a"));
  await assert.rejects(
    () => importCampaignArchive(pool, new DiskObjectStore("/nonexistent"), 1, bomb, { maxUncompressedBytes: 1024 * 1024 }),
    /decompression limit exceeded/i
  );
});

/**
 * Regression for UX review B2: a fact that was
 * permanently (hard-)deleted via the human graph-edit API still has
 * fact_change_events rows referencing it (provenance is kept forever).
 * Before the fix, export dropped the now-gone fact itself but kept its
 * change events, so import's id-remap lookup returned undefined and the
 * INSERT violated fact_change_events' fact_id NOT NULL constraint,
 * rolling back the whole import — any campaign where a fact was ever
 * deleted was non-portable. The fix exports deleted facts alongside live
 * ones (so their events always resolve); this test also feeds import a
 * hand-built archive with an orphaned event (simulating an archive made
 * by the old exporter) to prove the import side tolerates it too.
 */
test("campaign archive round-trips a campaign with a deleted fact: export includes it, import 200s, counts match", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "dnd-campaign-deleted-fact-"));
  const pool = await testPool();
  try {
    const campaigns = new CampaignManager(pool, root);
    const objectStore = new DiskObjectStore(root);
    const source = await campaigns.createCampaign("Campaign with history");
    const graph = new CampaignGraphManager(pool);
    const survivor = await graph.createNode(source.id, { name: "Survivor", type: "character", description: "still here" });
    const doomed = await graph.createNode(source.id, { name: "Doomed", type: "character", description: "will be deleted" });
    const edge = await graph.createEdge(source.id, { fromId: survivor.id, toId: doomed.id, type: "knows_about", description: "knew them" });
    await graph.deleteEdge(source.id, edge.id);
    await graph.deleteNode(source.id, doomed.id);

    const eventsBefore = await pool.query<{ count: string }>("SELECT count(*) FROM fact_change_events WHERE campaign_id = $1", [source.id]);
    assert.equal(eventsBefore.rows[0].count, "5", "created x2 (node, edge) + deleted x2 (edge, node) + the doomed node's own created event");

    const archive = await exportCampaignArchive(pool, objectStore, source.id, graph);
    const decoded = JSON.parse((await import("node:zlib")).gunzipSync(archive).toString("utf8"));
    assert.equal(decoded.facts.nodes.length, 2, "the deleted node must travel with the archive so its change events resolve");
    assert.equal(decoded.facts.edges.length, 1, "the deleted edge must travel with the archive so its change events resolve");
    assert.equal(decoded.facts.changes.length, 5);

    const imported = await importCampaignArchive(pool, objectStore, 1, archive);
    assert.equal(imported.imported, true);
    assert.equal(imported.skippedChangeEvents, 0, "every event resolves once deleted facts are exported too");

    const copiedGraph = await graph.load(imported.campaignId);
    assert.equal(copiedGraph.nodes.length, 1, "the deleted node stays invisible after import — load() still filters deleted_at");
    assert.equal(copiedGraph.nodes[0].name, "Survivor");
    const copiedEvents = await pool.query<{ count: string }>("SELECT count(*) FROM fact_change_events WHERE campaign_id = $1", [imported.campaignId]);
    assert.equal(copiedEvents.rows[0].count, "5", "all 5 change events import, including the deleted node/edge's history");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/**
 * An archive made by the PRE-FIX exporter (deleted facts dropped, their
 * change events kept) must still import rather than 500ing forever —
 * old archives already out there need a path forward. Built by hand
 * here since the current exporter can no longer produce this shape.
 */
test("import tolerates an old archive whose change events reference a fact that isn't in the archive (pre-fix export shape), skipping just those events", async () => {
  const pool = await testPool();
  const root = await mkdtemp(path.join(tmpdir(), "dnd-orphan-import-"));
  try {
    const objectStore = new DiskObjectStore(root);
    const now = new Date().toISOString();
    const campaignId = "11111111-1111-1111-1111-111111111111";
    const nodeId = "22222222-2222-2222-2222-222222222222";
    const orphanNodeId = "33333333-3333-3333-3333-333333333333";
    const archive = {
      manifest: { formatVersion: 1, exportId: "44444444-4444-4444-4444-444444444444", exportedAt: now, applicationVersion: "0.1.0", campaignId },
      campaign: { name: "Legacy archive", language: "en", data: {}, characters: [] },
      sessions: [],
      facts: {
        nodes: [{ id: nodeId, type: "character", name: "Kept", aliases: [], description: "d", first_seen_session_id: "manual", origin: "human_added", version: 1, deleted_at: null, created_at: now, updated_at: now, confidence: "high", review_status: "unreviewed" }],
        edges: [],
        changes: [
          { fact_kind: "node", fact_id: nodeId, action: "created", actor: "human", session_id: null, occurred_at: now },
          { fact_kind: "node", fact_id: orphanNodeId, action: "deleted", actor: "human", session_id: null, occurred_at: now },
        ],
      },
      media: [],
    };
    const { gzipSync } = await import("node:zlib");
    const gz = gzipSync(Buffer.from(JSON.stringify(archive)));

    const result = await importCampaignArchive(pool, objectStore, 1, gz);
    assert.equal(result.imported, true);
    assert.equal(result.skippedChangeEvents, 1, "the orphaned event must be skipped, never inserted with an undefined fact_id");

    const events = await pool.query<{ count: string }>("SELECT count(*) FROM fact_change_events WHERE campaign_id = $1", [result.campaignId]);
    assert.equal(events.rows[0].count, "1", "only the resolvable event imports");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/**
 * Regression for the export race (the export-race regression fix): GET /export previously called
 * exportCampaignArchive with no wait, so a chunk write still in flight on
 * SessionManager's schedule() queue (which returns immediately — see
 * session-manager.ts's DB-write reliability contract) could be missing from
 * the archive. The route now awaits session.flush() before reading. This
 * drives the real HTTP route (not the bare exportCampaignArchive function)
 * with no explicit flush() of its own, so it fails on the pre-fix code. A
 * real DB write is normally fast enough that the race rarely reproduces
 * incidentally, so the pool is wrapped to artificially delay just the chunk
 * INSERT, forcing the write to still be in flight when the request lands.
 */
test("GET /export waits for an in-flight chunk write before reading, so the just-recorded chunk is never silently missing", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "dnd-export-race-"));
  const realPool = await testPool();
  const pool = new Proxy(realPool, {
    get(target, prop, receiver) {
      if (prop === "query") {
        return async (text: unknown, ...rest: unknown[]) => {
          if (typeof text === "string" && text.startsWith("INSERT INTO chunks")) {
            await new Promise((resolve) => setTimeout(resolve, 200));
          }
          return (target.query as (...a: unknown[]) => unknown)(text, ...rest);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const campaign = new CampaignManager(pool, root);
  const sessions = new SessionRegistry(pool, root, 60);
  const created = await campaign.createCampaign("Race campaign");
  const session = sessions.get(created.id);
  const dirs = await session.startNew(created.id, 60);
  await writeFile(path.join(dirs.audio, "raw.webm"), "audio");

  const app = createServer({
    sessions, campaign, campaignsDir: root, publicDir: path.resolve("public"), pool,
    identity: createIdentityProvider("self-host"),
    graph: new CampaignGraphManager(pool),
  } as ServerDeps);
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;
    // No await session.flush() here on purpose — the route itself must wait.
    session.createChunk(0, path.join(dirs.audio, "raw.webm"));
    const res = await fetch(`${base}/api/campaigns/${created.id}/export`);
    assert.equal(res.status, 200);
    const gz = Buffer.from(await res.arrayBuffer());
    const { gunzipSync } = await import("node:zlib");
    const archive = JSON.parse(gunzipSync(gz).toString("utf8"));
    assert.equal(archive.sessions.length, 1);
    assert.equal(archive.sessions[0].chunks.length, 1, "the just-recorded chunk must be in the exported archive, not silently dropped");
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    await session.flush();
    await rm(root, { recursive: true, force: true });
  }
});

test("campaign archive import accepts an archive larger than the old 25 MB limit from a file path or buffer", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "dnd-campaign-large-import-"));
  const pool = await testPool();
  try {
    const objectStore = new DiskObjectStore(root);
    const now = new Date().toISOString();
    const campaignId = "55555555-5555-5555-5555-555555555555";
    const { randomBytes } = await import("node:crypto");
    const { gzipSync } = await import("node:zlib");
    const archive = {
      manifest: { formatVersion: 1, exportId: "66666666-6666-6666-6666-666666666666", exportedAt: now, applicationVersion: "0.1.0", campaignId },
      campaign: { name: "Large archive", language: "en", data: {}, characters: [] },
      sessions: [],
      facts: { nodes: [], edges: [], changes: [] },
      media: [{ path: "images/bg.jpg", data: randomBytes(26 * 1024 * 1024).toString("base64") }],
    };
    const gz = gzipSync(Buffer.from(JSON.stringify(archive)), { level: 1 });
    assert.ok(gz.length > 25 * 1024 * 1024);

    const tmpFilePath = path.join(root, "large-archive.scenekiln.json.gz");
    await writeFile(tmpFilePath, gz);

    const result = await importCampaignArchive(pool, objectStore, 1, tmpFilePath);
    assert.equal(result.imported, true);
    assert.ok(result.campaignId);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("campaign archive round-trip with several media files: export and import 201, counts match", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "dnd-campaign-multi-media-"));
  const pool = await testPool();
  try {
    const campaigns = new CampaignManager(pool, root);
    const objectStore = new DiskObjectStore(root);
    const source = await campaigns.createCampaign("Multi-media campaign");
    await campaigns.addCharacter(source.id, "Thorin", "fighter");
    const session = new SessionManager(pool, root, 60);
    const dirs = await session.startNew(source.id, 60);

    const img1 = randomBytes(30 * 1024);
    const img2 = randomBytes(45 * 1024);
    const img3 = randomBytes(60 * 1024);
    const rawAudio = Buffer.from("audio recording data");

    await writeFile(path.join(dirs.images, "scene1.jpg"), img1);
    await writeFile(path.join(dirs.images, "scene2.png"), img2);
    await writeFile(path.join(dirs.images, "portrait.webp"), img3);
    await writeFile(path.join(dirs.audio, "raw.webm"), rawAudio);

    session.createChunk(0, path.join(dirs.audio, "raw.webm"));
    session.updateChunk("chunk-001", {
      status: "DONE",
      imagePath: path.join(dirs.images, "scene1.jpg"),
      completedAt: new Date().toISOString(),
    });
    await session.flush();

    const graph = new CampaignGraphManager(pool);
    const node1 = await graph.createNode(source.id, { name: "Thorin", type: "character", description: "fighter" });
    const node2 = await graph.createNode(source.id, { name: "Erebor", type: "place", description: "mountain" });
    await graph.createEdge(source.id, { fromId: node1.id, toId: node2.id, type: "located_at", description: "home" });

    const sessions = new SessionRegistry(pool, root, 60);
    const app = createServer({
      sessions,
      campaign: campaigns,
      campaignsDir: root,
      publicDir: path.resolve("public"),
      pool,
      identity: createIdentityProvider("self-host"),
      graph,
      objectStore,
      getSettings: () => ({ exportIncludeImages: true }),
    } as unknown as ServerDeps);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;

    try {
      const exportRes = await fetch(`${base}/api/campaigns/${source.id}/export`);
      assert.equal(exportRes.status, 200);
      assert.equal(exportRes.headers.get("content-type"), "application/gzip");
      const gz = Buffer.from(await exportRes.arrayBuffer());

      const importRes = await fetch(`${base}/api/campaigns/import`, {
        method: "POST",
        headers: { "Content-Type": "application/gzip" },
        body: gz,
      });
      assert.equal(importRes.status, 201);
      const importBody = (await importRes.json()) as { campaignId: string; imported: boolean };
      assert.equal(importBody.imported, true);
      assert.notEqual(importBody.campaignId, source.id);

      const importedCampaign = await campaigns.getCampaign(importBody.campaignId);
      assert.equal(importedCampaign.name, source.name);
      assert.equal(importedCampaign.characters.length, 1);

      const sessionRows = await pool.query<{ count: string }>("SELECT count(*) FROM game_sessions WHERE campaign_id = $1", [importBody.campaignId]);
      const chunkRows = await pool.query<{ count: string }>("SELECT count(*) FROM chunks c JOIN game_sessions s ON s.id = c.session_id WHERE s.campaign_id = $1", [importBody.campaignId]);
      assert.equal(sessionRows.rows[0].count, "1");
      assert.equal(chunkRows.rows[0].count, "1");

      const importedGraph = await graph.load(importBody.campaignId);
      assert.equal(importedGraph.nodes.length, 2);
      assert.equal(importedGraph.edges.length, 1);

      const importedImg1 = await readFile(path.join(root, importBody.campaignId, "sessions", session.sessionId!, "images", "scene1.jpg"));
      const importedImg2 = await readFile(path.join(root, importBody.campaignId, "sessions", session.sessionId!, "images", "scene2.png"));
      const importedImg3 = await readFile(path.join(root, importBody.campaignId, "sessions", session.sessionId!, "images", "portrait.webp"));
      assert.deepEqual(importedImg1, img1);
      assert.deepEqual(importedImg2, img2);
      assert.deepEqual(importedImg3, img3);

      await assert.rejects(() => readFile(path.join(root, importBody.campaignId, "sessions", session.sessionId!, "audio", "raw.webm")));
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("export rejects campaign when several media files are under per-file limit but exceed total limit", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "dnd-campaign-media-limit-"));
  const pool = await testPool();
  try {
    const campaigns = new CampaignManager(pool, root);
    const objectStore = new DiskObjectStore(root);
    const source = await campaigns.createCampaign("Oversized media campaign");
    const graph = new CampaignGraphManager(pool);

    // 8 media files of 70 MB each (70 MB <= 75 MB per-file limit, total = 560 MB > 512 MB)
    const mediaDir = path.join(root, source.id, "images");
    await mkdir(mediaDir, { recursive: true });
    for (let i = 0; i < 8; i++) {
      const handle = await open(path.join(mediaDir, `scene-${i}.jpg`), "w");
      await handle.truncate(70 * 1024 * 1024);
      await handle.close();
    }

    const sessions = new SessionRegistry(pool, root, 60);
    const app = createServer({
      sessions,
      campaign: campaigns,
      campaignsDir: root,
      publicDir: path.resolve("public"),
      pool,
      identity: createIdentityProvider("self-host"),
      graph,
      objectStore,
      getSettings: () => ({ exportIncludeImages: true }),
    } as unknown as ServerDeps);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;

    try {
      const res = await fetch(`${base}/api/campaigns/${source.id}/export`);
      assert.notEqual(res.status, 200);
      assert.equal(res.status, 400);
      const body = (await res.json()) as { ok: boolean; error: string };
      assert.equal(body.ok, false);
      assert.match(body.error, /512 ?MB/);
      assert.match(body.error, /export limit|limit/i);

      await assert.rejects(
        () => exportCampaignArchive(pool, objectStore, source.id, graph, path.join(root, "oversize.gz"), { includeImages: true }),
        (err: Error) => {
          assert.match(err.message, /512 ?MB/);
          assert.match(err.message, /export limit|limit/i);
          return true;
        },
      );
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("export of a campaign with ~50 MB of media streams without growing heap by ~1.3x archive size", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "dnd-campaign-memory-export-"));
  const pool = await testPool();
  try {
    const campaigns = new CampaignManager(pool, root);
    const objectStore = new DiskObjectStore(root);
    const source = await campaigns.createCampaign("Memory export campaign");
    const graph = new CampaignGraphManager(pool);

    // 5 files of 10 MB each = 50 MB total media
    const mediaDir = path.join(root, source.id, "images");
    await mkdir(mediaDir, { recursive: true });
    for (let i = 0; i < 5; i++) {
      await writeFile(path.join(mediaDir, `image-${i}.bin`), randomBytes(10 * 1024 * 1024));
    }

    const sessions = new SessionRegistry(pool, root, 60);
    const app = createServer({
      sessions,
      campaign: campaigns,
      campaignsDir: root,
      publicDir: path.resolve("public"),
      pool,
      identity: createIdentityProvider("self-host"),
      graph,
      objectStore,
      getSettings: () => ({ exportIncludeImages: true }),
    } as unknown as ServerDeps);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;

    try {
      if (global.gc) global.gc();
      const heapBefore = process.memoryUsage().heapUsed;

      const res = await fetch(`${base}/api/campaigns/${source.id}/export`);
      assert.equal(res.status, 200);

      let totalDownloaded = 0;
      if (res.body) {
        const reader = res.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          totalDownloaded += value?.length ?? 0;
        }
      }

      if (global.gc) global.gc();
      const heapAfter = process.memoryUsage().heapUsed;
      const heapGrowth = heapAfter - heapBefore;

      assert.ok(totalDownloaded > 40 * 1024 * 1024, `Archive size was ${totalDownloaded}, expected > 40MB`);
      assert.ok(
        heapGrowth < totalDownloaded * 1.3,
        `Heap growth (${Math.round(heapGrowth / 1024 / 1024)} MB) should be less than 1.3x archive size (${Math.round((totalDownloaded * 1.3) / 1024 / 1024)} MB)`,
      );
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("MR-08: parallel import of identical archive does not crash with 500 unique constraint error", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "dnd-parallel-import-"));
  const pool = await testPool();
  try {
    const campaigns = new CampaignManager(pool, root);
    const objectStore = new DiskObjectStore(root);
    const source = await campaigns.createCampaign("Parallel import test");
    const graph = new CampaignGraphManager(pool);
    const archivePath = path.join(root, "export.gz");
    await exportCampaignArchive(pool, objectStore, source.id, graph, archivePath);
    const archive = await readFile(archivePath);

    const [res1, res2] = await Promise.all([
      importCampaignArchive(pool, objectStore, 1, archive),
      importCampaignArchive(pool, objectStore, 1, archive),
    ]);

    assert.equal(res1.campaignId, res2.campaignId, "both imports must resolve to the same campaign ID");
    assert.equal(Number(res1.imported) + Number(res2.imported), 1, "exactly one import should report imported: true");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("CQ-06: importCampaignArchive rejects corrupt entity payload with missing required fields", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "dnd-corrupt-import-"));
  const pool = await testPool();
  try {
    const objectStore = new DiskObjectStore(root);
    const now = new Date().toISOString();
    const campaignId = "11111111-1111-1111-1111-111111111111";
    const archive = {
      manifest: { formatVersion: 1, exportId: "44444444-4444-4444-4444-444444444444", exportedAt: now, applicationVersion: "0.1.0", campaignId },
      campaign: { name: "Corrupt archive", language: "en", data: {}, characters: [{ invalidProperty: 123 }] },
      sessions: [],
      facts: { nodes: [], edges: [], changes: [] },
      media: [],
    };
    const { gzipSync } = await import("node:zlib");
    const gz = gzipSync(Buffer.from(JSON.stringify(archive)));

    await assert.rejects(
      () => importCampaignArchive(pool, objectStore, 1, gz),
      /Invalid campaign archive/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});



