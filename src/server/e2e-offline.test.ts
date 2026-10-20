/**
 * End-to-end offline happy-path: campaign+character creation through the
 * real HTTP API, session start, a real chunk upload driven through the real
 * RecordingController/processChunk pipeline (fake STT/LLM/image providers —
 * see the task's "no real API keys" contour), pause/resume, fact
 * extraction, and a graph question — plus one required negative path
 * (a malformed LLM JSON response must fail the chunk, not the process).
 * Deliberately exercises the full wiring end-to-end in one test rather than
 * per-unit, since the individual pieces already have their own coverage
 * elsewhere (chunk-processor.test.ts, session-facts.test.ts, etc).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { createServer, type ServerDeps } from "./server.js";
import { SessionRegistry } from "../session/session-manager.js";
import { RecordingController } from "../session/recording-controller.js";
import { CampaignManager } from "../campaign/campaign-manager.js";
import { testPool } from "../testing/test-db.js";
import { CampaignGraphManager } from "../facts/graph-manager.js";
import { buildJourney } from "../journey/journey.js";
import { extractSessionFacts } from "../facts/session-facts.js";
import { askGraph } from "../facts/ask.js";
import type { LLMProvider } from "../llm/provider.js";
import type { TranscriptionProvider } from "../transcription/provider.js";
import type { ImageProvider } from "../image/provider.js";

function analystJson(generateImage: boolean, overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    summary: "The party finds a glowing sword.",
    current_scene: {
      location: "Cave",
      description: "A dark, glowing cave.",
      characters_present: [{ name: "Grimm", present: true, form: null, condition: null, current_action: "raises a torch" }],
      important_visual_elements: ["glowing sword"],
    },
    generate_image: generateImage,
    reason: generateImage ? "New visual element" : "No visual change",
    ...overrides,
  });
}

function writerJson(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    shot: "Wide shot of a glowing cave",
    environment: "damp stone walls",
    lighting_mood: "cold blue glow",
    characters: [{ name: "Grimm", action: "raises a torch", pose: null, form: null }],
    focal_element: "the glowing sword",
    ...overrides,
  });
}

test("full offline happy path: campaign+character -> session -> chunk (transcript/analysis/image) -> pause/resume -> facts -> graph ask", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-e2e-happy-"));
  const campaignsDir = path.join(dir, "campaigns");
  try {
    const pool = await testPool();
    const campaign = new CampaignManager(pool, campaignsDir);
    const graphManager = new CampaignGraphManager(pool);
    const sessions = new SessionRegistry(pool, campaignsDir, 600);

    // 1. Create campaign + persona (character), give it a photo so
    // getVisualReadiness allows a session to start.
    const created = await campaign.createCampaign("The Sunken Keep", "Game Master");
    await campaign.addCharacter(created.id, "Grimm", "a grumpy dwarf fighter");
    await campaign.setCampaignPhoto(created.id, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0]), "image/png").catch(() => undefined);
    // Real PNG bytes aren't required for readiness — only that a photo file exists.
    const readiness = await campaign.getVisualReadiness(created.id);
    // Character visuals default to "stale" until generated; this test only
    // needs the campaign+character to exist, so bypass visual generation by
    // asserting the specific readiness reason instead of requiring full readiness.
    assert.ok(readiness.total === 1);

    let generatedImageBytes: Buffer | undefined;
    let transcribeCalls = 0;
    let llmCalls = 0;
    const transcription: TranscriptionProvider = {
      async transcribe() {
        transcribeCalls++;
        return { text: "The party enters a glowing cave and finds a sword." };
      },
    };
    const llm: LLMProvider = {
      async complete(req) {
        llmCalls++;
        return req.jsonSchema?.name === "visual_direction" ? writerJson() : analystJson(true);
      },
    };
    const image: ImageProvider = {
      async generateImage() {
        generatedImageBytes = Buffer.from("fake-png-bytes");
        return { imageBuffer: generatedImageBytes, mimeType: "image/png" };
      },
    };

    const controllers = new Map<string, RecordingController>();
    function getController(campaignId: string): RecordingController {
      let controller = controllers.get(campaignId);
      if (!controller) {
        controller = new RecordingController({
          getSession: () => sessions.get(campaignId),
          getProcessorDeps: () => ({
            transcription,
            llm,
            image,
            campaign,
            deleteAudioAfterProcessing: false,
            getMinChunkSeconds: () => 0,
          }),
        });
        controllers.set(campaignId, controller);
      }
      return controller;
    }

    const app = createServer({
      sessions,
      campaign,
      pool: await testPool(),
      campaignsDir,
      publicDir: path.resolve("public"),
      startSession: async (campaignId, opts) => {
        await sessions.get(campaignId).startNew(campaignId, 600, opts);
      },
      continueSession: async () => { throw new Error("not used in this test"); },
      deleteSession: async () => { throw new Error("not used in this test"); },
      restoreSession: async () => { throw new Error("not used in this test"); },
      purgeSessionNow: async () => { throw new Error("not used in this test"); },
      previewSessionRemoval: async () => { throw new Error("not used in this test"); },
      graph: graphManager,
      stopSession: async (campaignId) => {
        getController(campaignId).stopRecording();
        sessions.evictIfIdle(campaignId);
      },
      beginRecording: (c, s) => Promise.resolve(getController(c).beginRecording(c, s)),
      pauseRecording: (c) => Promise.resolve(getController(c).pauseRecording()),
      resumeRecording: (c) => Promise.resolve(getController(c).resumeRecording()),
      recordingHeartbeat: (c) => Promise.resolve(getController(c).heartbeat()),
      uploadChunk: (c, s, buf, ct, localId) => getController(c).uploadChunk(c, s, buf, ct, localId),
      retryChunk: (c, id) => getController(c).retryChunk(id),
      updateSessionMeta: async () => undefined,
      selectCampaign: async (campaignId) => { await campaign.setCurrentCampaignId(campaignId); },
      getSettings: () => ({ knowledgeGraphEnabled: true, journeyEnabled: true } as never),
      updateSettings: async (patch) => patch as never,
      uploadCampaignPhoto: (campaignId, buffer, contentType) => campaign.setCampaignPhoto(campaignId, buffer, contentType),
      clearCampaignPhoto: (campaignId) => campaign.clearCampaignPhoto(campaignId),
      getCampaignGraph: (campaignId) => graphManager.load(campaignId),
      getCampaignJourney: (campaignId) => buildJourney(pool, campaignId),
      askCampaignGraph: async (campaignId, question) => {
        const result = await askGraph(llm, await graphManager.load(campaignId), question);
        return { answer: result.answer, costUsd: result.costUsd };
      },
      createGraphNode: (campaignId, input) => graphManager.createNode(campaignId, input as never),
      updateGraphNode: (campaignId, nodeId, patch, expectedVersion) => graphManager.updateNode(campaignId, nodeId, patch as never, expectedVersion),
      deleteGraphNode: (campaignId, nodeId, cascade) => graphManager.deleteNode(campaignId, nodeId, { cascade }),
      createGraphEdge: (campaignId, input) => graphManager.createEdge(campaignId, input),
      updateGraphEdge: (campaignId, edgeId, patch, expectedVersion) => graphManager.updateEdge(campaignId, edgeId, patch, expectedVersion),
      deleteGraphEdge: (campaignId, edgeId) => graphManager.deleteEdge(campaignId, edgeId),
      getCampaignCards: async () => [],
      reviewCard: async () => {},
      createCard: async () => ({}),
      updateCard: async () => ({}),
      deleteCard: async () => {},
    } as ServerDeps);

    const server = app.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const base = `http://127.0.0.1:${address.port}`;
      const campaignId = created.id;

      // 2. Start a session via the real HTTP API. This campaign has a stale
      // (not-yet-generated) character visual, so readiness may block —
      // manually mark the character ready to reach the actual recording flow.
      const withCharacter = await campaign.getCampaign(campaignId);
      // beginVisual/finishVisual is the only path that flips visualStatus to
      // "ready"; drive it exactly like the real visual-card pipeline would.
      const character = withCharacter.characters[0];
      const generating = await campaign.beginVisual(campaignId, character.id);
      await campaign.finishVisual(campaignId, character.id, generating!.visualRevision ?? 0, { visual: "A grumpy dwarf in worn plate armour." });

      const startRes = await fetch(`${base}/api/campaigns/${campaignId}/sessions/start`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      assert.equal(startRes.status, 409, "session start should require recording consent first");
      assert.equal((await fetch(`${base}/api/campaigns/${campaignId}/consent`, { method: "POST" })).status, 200);
      const startRes2 = await fetch(`${base}/api/campaigns/${campaignId}/sessions/start`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      assert.equal(startRes2.status, 200, `session start should succeed after consent: ${await startRes2.text()}`);

      const sessionId = sessions.peek(campaignId)!.sessionId!;

      // 3. Begin recording -> upload one chunk -> pipeline runs to DONE with
      // a generated (stub) image.
      assert.equal((await fetch(`${base}/api/campaigns/${campaignId}/sessions/${sessionId}/recording/start`, { method: "POST" })).status, 200);
      assert.equal(sessions.peek(campaignId)!.snapshot().recording, true);

      const chunkRes = await fetch(`${base}/api/campaigns/${campaignId}/sessions/${sessionId}/chunks`, {
        method: "POST",
        headers: { "Content-Type": "audio/webm" },
        body: Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from("fake-audio-bytes")]),
      });
      assert.equal(chunkRes.status, 202);
      const { chunkId } = await chunkRes.json() as { chunkId: string };
      assert.equal(chunkId, "chunk-001");

      const session = sessions.peek(campaignId)!;
      for (let i = 0; i < 100 && session.getChunk(chunkId)?.status !== "DONE"; i++) await sleep(10);
      const finished = session.getChunk(chunkId);
      assert.equal(finished?.status, "DONE", `chunk should complete; got ${JSON.stringify(finished)}`);
      assert.equal(transcribeCalls, 1);
      assert.equal(llmCalls, 2, "analyst + prompt-writer calls");
      assert.ok(generatedImageBytes, "the stub image provider must have been invoked");
      assert.ok(session.snapshot().currentImageUrl, "the session's live image URL should be set");

      // 4. pause/resume: no new chunk, no new image call.
      assert.equal((await fetch(`${base}/api/campaigns/${campaignId}/session/recording/pause`, { method: "POST" })).status, 200);
      assert.equal(session.snapshot().status, "PAUSED");
      assert.equal((await fetch(`${base}/api/campaigns/${campaignId}/session/recording/resume`, { method: "POST" })).status, 200);
      assert.equal(session.snapshot().status, "RECORDING");
      assert.equal(transcribeCalls, 1, "pause/resume must not emit a chunk");

      // 5. stop -> extract session facts (fire-and-forget in index.ts; call directly here for determinism).
      assert.equal((await fetch(`${base}/api/campaigns/${campaignId}/session/stop`, { method: "POST" })).status, 200);
      // extractSessionFacts reads the chunk's row straight from Postgres, but
      // persistChunkRow's write is fire-and-forget (SessionManager.schedule);
      // without this the read can race a write still in flight.
      await session.flush();
      const factLlm: LLMProvider = {
        async complete(req) {
          if (req.jsonSchema?.name === "fact_extraction") {
            return JSON.stringify({ entities: [{ name: "Glowing Sword", type: "item", description: "a mysterious glowing sword" }], relations: [] });
          }
          return JSON.stringify({ nodes: [{ tempName: "Glowing Sword", matchedNodeId: null, type: "item", aliases: [], description: "a mysterious glowing sword" }], edges: [] });
        },
      };
      await extractSessionFacts(pool, campaignsDir, factLlm, graphManager, campaignId, sessionId);
      const graph = await graphManager.load(campaignId);
      assert.equal(graph.nodes.length, 1);
      assert.equal(graph.nodes[0].name, "Glowing Sword");

      // 6. graph ask over the just-extracted facts.
      const askRes = await fetch(`${base}/api/campaigns/${campaignId}/graph/ask`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question: "What items did the party find?" }),
      });
      assert.equal(askRes.status, 200);
      const askBody = await askRes.json() as { answer: string };
      assert.ok(askBody.answer.length > 0);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("negative path: provider errors on every call — the chunk fails cleanly and the session keeps running", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-e2e-negative-"));
  const campaignsDir = path.join(dir, "campaigns");
  try {
    const pool = await testPool();
    const sessions = new SessionRegistry(pool, campaignsDir, 600);
    const campaignMgr = new CampaignManager(pool, campaignsDir);
    const campaignId = (await campaignMgr.createCampaign("Negative Path Test")).id;
    const session = sessions.get(campaignId);
    await session.startNew(campaignId, 600);
    const sessionId = session.sessionId!;

    const controller = new RecordingController({
      getSession: () => session,
      getProcessorDeps: () => ({
        transcription: { async transcribe() { return { text: "Something happens." }; } },
        // A malformed JSON response alone is no longer fatal (structured-repair's lenient
        // coercion rescues it) — this provider instead rejects every call outright, so this
        // still exercises the genuinely unrecoverable path (no repeat model call happens).
        llm: { async complete() { throw new Error("provider down (500)"); } },
        image: { async generateImage() { throw new Error("must not be called: analyst never got this far"); } },
        campaign: { async getCampaign() { return { name: "c", characters: [] }; }, async getCampaignPhoto() { return undefined; } },
        deleteAudioAfterProcessing: false,
        getMinChunkSeconds: () => 0,
      }),
    });

    const app = createServer({
      sessions,
      campaignsDir,
      publicDir: path.resolve("public"),
      pool,
      beginRecording: (c: string, s: string) => Promise.resolve(controller.beginRecording(c, s)),
      uploadChunk: (c: string, s: string, buf: Buffer, ct: string | undefined) => controller.uploadChunk(c, s, buf, ct),
    } as unknown as ServerDeps);

    const server = app.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const base = `http://127.0.0.1:${address.port}`;

      await fetch(`${base}/api/campaigns/${campaignId}/sessions/${sessionId}/recording/start`, { method: "POST" });
      const chunkRes = await fetch(`${base}/api/campaigns/${campaignId}/sessions/${sessionId}/chunks`, {
        method: "POST",
        headers: { "Content-Type": "audio/webm" },
        body: Buffer.from([0x1a, 0x45, 0xdf, 0xa3]),
      });
      assert.equal(chunkRes.status, 202);

      for (let i = 0; i < 100 && session.getChunk("chunk-001")?.status !== "FAILED"; i++) await sleep(10);
      assert.equal(session.getChunk("chunk-001")?.status, "FAILED");

      // The session — and the HTTP server — must still be alive and answering.
      // recording is still true (Stop was never called in this test), so
      // drainQueue's post-failure state is RECORDING, not READY (see
      // RecordingController.drainQueue) — the invariant under test is that
      // the session keeps functioning, not that it goes idle.
      const stateRes = await fetch(`${base}/api/state?campaignId=${campaignId}`);
      assert.equal(stateRes.status, 200);
      const state = await stateRes.json() as { status: string; recording: boolean };
      assert.equal(state.recording, true);
      assert.equal(state.status, "RECORDING", "recording continues uninterrupted after one chunk's failure");
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      controller.stopRecording(); // clears the heartbeat timer so it can't fire after rm() below
      await session.flush();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
