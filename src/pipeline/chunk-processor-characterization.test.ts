import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { processChunk, type ChunkProcessorDeps, type CampaignSceneSource, BALANCE_SKIP_REASON } from "./chunk-processor.js";
import { SessionManager, sessionDirs } from "../session/session-manager.js";
import type { TranscriptionProvider } from "../transcription/provider.js";
import type { LLMProvider } from "../llm/provider.js";
import type { ImageProvider } from "../image/provider.js";
import { testPool } from "../testing/test-db.js";
import { CampaignManager } from "../campaign/campaign-manager.js";
import { BillingLedger } from "../billing/ledger.js";
import { createEdition, type SpendGate } from "../identity/edition.js";
import { ProviderCostError } from "../costs/provider-cost-error.js";

function analystJson(generateImage: boolean, overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    summary: "A thrilling battle unfolds.",
    current_scene: {
      location: "Dragon Lair",
      description: "A dark cavern littered with bones.",
      characters_present: [{ name: "Warrior", present: true, form: null, condition: null, current_action: "readies a shield" }],
      important_visual_elements: ["smoldering embers"],
    },
    generate_image: generateImage,
    reason: generateImage ? "Climactic action scene" : "Discussion only",
    ...overrides,
  });
}

function writerJson(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    shot: "Wide dynamic angle of warrior facing dragon",
    environment: "cavern with smoldering embers",
    lighting_mood: "dim and fiery",
    characters: [{ name: "Warrior", action: "readies a shield", pose: null, form: null }],
    focal_element: null,
    ...overrides,
  });
}

function storyJson(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    speakers: [{ speaker: "1", character: "Warrior", confidence: "high" }],
    events: [{ who: ["Warrior"], action: "readies a shield", target: null, where: "cavern", kind: "fought", confidence: "high", evidence: null }],
    new_entities: [],
    meta_ignored: false,
    present: ["Warrior"],
    ...overrides,
  });
}

let sharedCampaignId: string | undefined;

async function getCampaignId(): Promise<{ pool: Awaited<ReturnType<typeof testPool>>; campaignId: string }> {
  const pool = await testPool();
  if (!sharedCampaignId) {
    const dir = await mkdtemp(path.join(tmpdir(), "dnd-char-campaign-"));
    const campaign = new CampaignManager(pool, dir);
    const created = await campaign.createCampaign("Characterization Test Campaign");
    sharedCampaignId = created.id;
  }
  return { pool, campaignId: sharedCampaignId };
}

let sessionSetupQueue: Promise<unknown> = Promise.resolve();
function serializeSessionSetup<T>(fn: () => Promise<T>): Promise<T> {
  const result = sessionSetupQueue.then(fn, fn);
  sessionSetupQueue = result.catch(() => undefined);
  return result;
}

async function withSession(fn: (ctx: { session: SessionManager; dirs: ReturnType<typeof sessionDirs>; campaignId: string; campaignsDir: string; pool: Awaited<ReturnType<typeof testPool>> }) => Promise<void>) {
  const base = await mkdtemp(path.join(tmpdir(), "dnd-char-test-"));
  const { pool, campaignId } = await getCampaignId();
  const session = new SessionManager(pool, base, 10);
  await serializeSessionSetup(async () => {
    await session.startNew(campaignId, 10);
    session.endSession("characterization test setup");
    await session.flush();
  });
  const dirs = sessionDirs(base, campaignId, session.sessionId!);
  try {
    await fn({ session, dirs, campaignId, campaignsDir: base, pool });
  } finally {
    await session.flush();
    await rm(base, { recursive: true, force: true });
  }
}

const basicCampaign: CampaignSceneSource = {
  async getCampaign() {
    return {
      name: "Characterization Campaign",
      characters: [{ id: "c-1", name: "Warrior", description: "Brave fighter", playerName: "Alice" }],
    };
  },
  async getCampaignPhoto() {
    return undefined;
  },
};

// --------------------------------------------------------------------------
// 1. Order of provider calls & skipping under flags/conditions
// --------------------------------------------------------------------------

test("characterization invariant 1a: call order for full pipeline with diarized STT, analyst, prompt writer, image, story", async () => {
  await withSession(async ({ session, dirs, pool }) => {
    const chunk = session.createChunk(0, "/fake/chunk-001.wav");
    const callTrace: string[] = [];

    const transcription: TranscriptionProvider = {
      async transcribe() {
        callTrace.push("stt");
        return {
          text: "Speaker 1: I draw my sword. Speaker 2: Let us advance.",
          segments: [
            { start: 0, end: 2, text: "I draw my sword.", speaker: 1 },
            { start: 2, end: 4, text: "Let us advance.", speaker: 2 },
          ],
          model: "fake-stt",
          costUsd: 0.005,
        };
      },
    };

    const llm: LLMProvider = {
      async complete(req) {
        if (req.jsonSchema?.name === "speaker_attribution") {
          callTrace.push("speaker_attribution");
          return JSON.stringify({
            speakers: [{ label: "Speaker 1", character: "Warrior", confidence: "high" }],
          });
        }
        if (req.jsonSchema?.name === "scene_analysis") {
          callTrace.push("scene_analysis");
          return analystJson(true);
        }
        if (req.jsonSchema?.name === "visual_direction") {
          callTrace.push("prompt_writer");
          return writerJson();
        }
        if (req.jsonSchema?.name === "chunk_story") {
          callTrace.push("story");
          return storyJson();
        }
        throw new Error(`Unexpected LLM schema: ${req.jsonSchema?.name}`);
      },
    };

    const image: ImageProvider = {
      async generateImage() {
        callTrace.push("image");
        return {
          imageBuffer: Buffer.from("fake-png-data"),
          mimeType: "image/png",
          model: "fake-image-gen",
          costUsd: 0.02,
        };
      },
    };

    const deps: ChunkProcessorDeps = {
      transcription,
      llm,
      image,
      session,
      dirs,
      campaign: basicCampaign,
      deleteAudioAfterProcessing: false,
      pool,
      getModels: () => ({ story: "story-model", analyst: "analyst-model", promptWriter: "writer-model" }),
    };

    await processChunk(deps, chunk);

    // Call order: STT -> speaker attribution -> scene analysis -> prompt writer -> image (and story triggered concurrently after analysis)
    assert.deepEqual(callTrace, ["stt", "speaker_attribution", "scene_analysis", "prompt_writer", "story", "image"]);

    const final = session.getChunk(chunk.id)!;
    assert.equal(final.status, "DONE");
    assert.ok(final.transcript);
    assert.ok(final.analysis);
    assert.ok(final.imagePath);
    assert.ok(final.analysis?.story);
    assert.equal(final.speakerAttribution?.speakers?.length, 1);
  });
});

test("characterization invariant 1b: prompt writer and image are skipped when analyst chooses generate_image=false", async () => {
  await withSession(async ({ session, dirs, pool }) => {
    const chunk = session.createChunk(0, "/fake/chunk-001.wav");
    const callTrace: string[] = [];

    const transcription: TranscriptionProvider = {
      async transcribe() {
        callTrace.push("stt");
        return { text: "We sit and discuss lore.", model: "stt-model", costUsd: 0.001 };
      },
    };

    const llm: LLMProvider = {
      async complete(req) {
        if (req.jsonSchema?.name === "scene_analysis") {
          callTrace.push("scene_analysis");
          return analystJson(false);
        }
        if (req.jsonSchema?.name === "chunk_story") {
          callTrace.push("story");
          return storyJson();
        }
        throw new Error(`Unexpected LLM schema: ${req.jsonSchema?.name}`);
      },
    };

    const image: ImageProvider = {
      async generateImage() {
        callTrace.push("image");
        throw new Error("Image should not be called when generate_image=false");
      },
    };

    const deps: ChunkProcessorDeps = {
      transcription,
      llm,
      image,
      session,
      dirs,
      campaign: basicCampaign,
      deleteAudioAfterProcessing: false,
      pool,
      getModels: () => ({ story: "story-model" }),
    };

    await processChunk(deps, chunk);

    assert.deepEqual(callTrace, ["stt", "scene_analysis", "story"]);
    const final = session.getChunk(chunk.id)!;
    assert.equal(final.status, "DONE");
    assert.equal(final.analysis?.generate_image, false);
    assert.equal(final.imagePath, undefined);
  });
});

test("characterization invariant 1c: silent transcript skips analysis, prompt writer, image, and story", async () => {
  await withSession(async ({ session, dirs, pool }) => {
    const chunk = session.createChunk(0, "/fake/chunk-001.wav");
    const callTrace: string[] = [];

    const transcription: TranscriptionProvider = {
      async transcribe() {
        callTrace.push("stt");
        return { text: "   ...   ", model: "stt-model" }; // empty/whitespace/punctuation only
      },
    };

    const llm: LLMProvider = {
      async complete() {
        throw new Error("LLM should not be called on silent transcript");
      },
    };

    const image: ImageProvider = {
      async generateImage() {
        throw new Error("Image should not be called on silent transcript");
      },
    };

    const deps: ChunkProcessorDeps = {
      transcription,
      llm,
      image,
      session,
      dirs,
      campaign: basicCampaign,
      deleteAudioAfterProcessing: false,
      pool,
    };

    await processChunk(deps, chunk);

    assert.deepEqual(callTrace, ["stt"]);
    const final = session.getChunk(chunk.id)!;
    assert.equal(final.status, "DONE");
    assert.ok(final.skipReason?.includes("skipped"));
    assert.equal(final.analysis, undefined);
  });
});

// --------------------------------------------------------------------------
// 2. Spend gate sequence, ledger snapshot, and insufficient balance handling
// --------------------------------------------------------------------------

test("characterization invariant 2a: spend gate reserve/settle sequence and ledger snapshot for full chunk", async () => {
  await withSession(async ({ session, dirs, pool }) => {
    const billing = new BillingLedger(pool);
    const accountId = 1;
    await billing.grantPromo({
      accountId,
      amountMicrosUsd: 10_000_000,
      reason: "test: spend gate snapshot",
      issuedByAccountId: 1,
      idempotencyKey: crypto.randomUUID(),
    });

    const gateCalls: { action: "reserve" | "settle"; callType: string; amountMicros: number; ref: string }[] = [];
    const baseGate = createEdition("hosted", billing).spendGate;

    const spyGate: SpendGate = {
      async reserve(acc, amountMicros, ref) {
        const parts = ref.split(":");
        const callType = parts[1] ?? parts[0];
        gateCalls.push({ action: "reserve", callType, amountMicros, ref });
        return baseGate.reserve(acc, amountMicros, ref);
      },
      async settle(acc, ref, actualAmountMicros) {
        const parts = ref.split(":");
        const callType = parts[1] ?? parts[0];
        gateCalls.push({ action: "settle", callType, amountMicros: actualAmountMicros, ref });
        return baseGate.settle(acc, ref, actualAmountMicros);
      },
    };

    const chunk = session.createChunk(0, "/fake/chunk-001.wav");

    const transcription: TranscriptionProvider = {
      async transcribe() {
        return { text: "We enter the dark tower.", model: "whisper", costUsd: 0.006 };
      },
    };

    const llm: LLMProvider = {
      async complete(req) {
        if (req.jsonSchema?.name === "scene_analysis") return analystJson(true);
        if (req.jsonSchema?.name === "visual_direction") return writerJson();
        if (req.jsonSchema?.name === "chunk_story") return storyJson();
        throw new Error(`Unexpected schema: ${req.jsonSchema?.name}`);
      },
    };

    const image: ImageProvider = {
      async generateImage() {
        return { imageBuffer: Buffer.from("img"), mimeType: "image/png", model: "dall-e", costUsd: 0.04 };
      },
    };

    const deps: ChunkProcessorDeps = {
      transcription,
      llm,
      image,
      session,
      dirs,
      campaign: basicCampaign,
      deleteAudioAfterProcessing: false,
      pool,
      spendGate: spyGate,
      getGenerationReserveUsd: () => 0.05, // 50,000 micros
    };

    await processChunk(deps, chunk);

    // Verify exact sequence of reserve and settle calls for a typical chunk:
    // 1. STT reserve -> settle (6,000 micros)
    // 2. Analyst reserve -> settle (50,000 micros reserve kept because fake LLM reported null cost)
    // 3. Image reserve -> settle (40,000 micros)
    assert.deepEqual(
      gateCalls.map((c) => ({ action: c.action, callType: c.callType, amountMicros: c.amountMicros })),
      [
        { action: "reserve", callType: "stt", amountMicros: 50000 },
        { action: "settle", callType: "stt", amountMicros: 6000 },
        { action: "reserve", callType: "analyst", amountMicros: 50000 },
        { action: "settle", callType: "analyst", amountMicros: 50000 },
        { action: "reserve", callType: "image", amountMicros: 50000 },
        { action: "settle", callType: "image", amountMicros: 40000 },
      ],
    );
  });
});

test("characterization invariant 2b: insufficient balance at analyst stage runs STT then marks DONE with BALANCE_SKIP_REASON", async () => {
  await withSession(async ({ session, dirs, pool }) => {
    let callCount = 0;
    // Allow STT reserve (call 1), but reject Analyst reserve (call 2)
    const controlledGate: SpendGate = {
      async reserve() {
        callCount++;
        return { allowed: callCount === 1 };
      },
      async settle() {},
    };

    const chunk = session.createChunk(0, "/fake/chunk-001.wav");

    const transcription: TranscriptionProvider = {
      async transcribe() {
        return { text: "We prepare for the ritual.", model: "stt", costUsd: 0.001 };
      },
    };

    const llm: LLMProvider = {
      async complete() {
        throw new Error("LLM should not be called when analyst reserve fails");
      },
    };

    const image: ImageProvider = {
      async generateImage() {
        throw new Error("Image should not be called when analyst reserve fails");
      },
    };

    const deps: ChunkProcessorDeps = {
      transcription,
      llm,
      image,
      session,
      dirs,
      campaign: basicCampaign,
      deleteAudioAfterProcessing: false,
      pool,
      spendGate: controlledGate,
      getGenerationReserveUsd: () => 0.05,
    };

    await processChunk(deps, chunk);

    const final = session.getChunk(chunk.id)!;
    assert.equal(final.status, "DONE");
    assert.equal(final.skipReason, BALANCE_SKIP_REASON);
    assert.ok(final.transcript); // STT succeeded and transcript was written
    assert.equal(final.analysis, undefined);
  });
});

test("characterization invariant 2c: insufficient balance at image stage runs STT and analysis, then marks DONE and sets imageGenStatus FAILED", async () => {
  await withSession(async ({ session, dirs, pool }) => {
    let callCount = 0;
    // Allow STT (1) and Analyst (2), but reject Image (3)
    const controlledGate: SpendGate = {
      async reserve() {
        callCount++;
        return { allowed: callCount <= 2 };
      },
      async settle() {},
    };

    const chunk = session.createChunk(0, "/fake/chunk-001.wav");

    const transcription: TranscriptionProvider = {
      async transcribe() {
        return { text: "The dragon breathes fire.", model: "stt", costUsd: 0.001 };
      },
    };

    const llm: LLMProvider = {
      async complete(req) {
        if (req.jsonSchema?.name === "scene_analysis") return analystJson(true);
        if (req.jsonSchema?.name === "visual_direction") return writerJson();
        throw new Error("Unexpected LLM call");
      },
    };

    const image: ImageProvider = {
      async generateImage() {
        throw new Error("Image should not be called when image reserve fails");
      },
    };

    const deps: ChunkProcessorDeps = {
      transcription,
      llm,
      image,
      session,
      dirs,
      campaign: basicCampaign,
      deleteAudioAfterProcessing: false,
      pool,
      spendGate: controlledGate,
      getGenerationReserveUsd: () => 0.05,
    };

    await processChunk(deps, chunk);

    const final = session.getChunk(chunk.id)!;
    assert.equal(final.status, "DONE");
    assert.equal(final.skipReason, BALANCE_SKIP_REASON);
    assert.ok(final.transcript);
    assert.ok(final.analysis);
    assert.equal(final.imagePath, undefined);
    assert.equal(session.snapshot().imageGenStatus, "FAILED");
  });
});

test("characterization invariant 2d: ProviderCostError on failure settles partial cost instead of full reserve", async () => {
  await withSession(async ({ session, dirs, pool }) => {
    let settledMicros: number | undefined;
    const controlledGate: SpendGate = {
      async reserve() {
        return { allowed: true };
      },
      async settle(_acc, _ref, actual) {
        settledMicros = actual;
      },
    };

    const chunk = session.createChunk(0, "/fake/chunk-001.wav");

    const transcription: TranscriptionProvider = {
      async transcribe() {
        throw new ProviderCostError("Groq quota exceeded after partial stream", "whisper-large", 0.003);
      },
    };

    const llm: LLMProvider = {
      async complete() {
        throw new Error("Should not be called");
      },
    };

    const image: ImageProvider = {
      async generateImage() {
        throw new Error("Should not be called");
      },
    };

    const deps: ChunkProcessorDeps = {
      transcription,
      llm,
      image,
      session,
      dirs,
      campaign: basicCampaign,
      deleteAudioAfterProcessing: false,
      pool,
      spendGate: controlledGate,
      getGenerationReserveUsd: () => 0.05,
    };

    await processChunk(deps, chunk);

    const final = session.getChunk(chunk.id)!;
    assert.equal(final.status, "FAILED");
    assert.ok(final.error?.includes("TRANSCRIBING"));
    // 0.003 USD = 3000 micros settled
    assert.equal(settledMicros, 3000);
  });
});

// --------------------------------------------------------------------------
// 3. Status transitions, stage_results, generation_costs, and retry idempotency
// --------------------------------------------------------------------------

test("characterization invariant 3a: stage_results and generation_costs are persisted in DB on success", async () => {
  await withSession(async ({ session, dirs, pool, campaignId }) => {
    const chunk = session.createChunk(1, "/fake/chunk-002.wav");

    const transcription: TranscriptionProvider = {
      async transcribe() {
        return { text: "We inspect the ancient mural.", model: "groq-whisper", costUsd: 0.004 };
      },
    };

    const llm: LLMProvider = {
      async complete(req) {
        if (req.jsonSchema?.name === "scene_analysis") return analystJson(true);
        if (req.jsonSchema?.name === "visual_direction") return writerJson();
        throw new Error("Unexpected LLM call");
      },
    };

    const image: ImageProvider = {
      async generateImage() {
        return { imageBuffer: Buffer.from("image-bytes"), mimeType: "image/png", model: "sdxl", costUsd: 0.03 };
      },
    };

    const deps: ChunkProcessorDeps = {
      transcription,
      llm,
      image,
      session,
      dirs,
      campaign: basicCampaign,
      deleteAudioAfterProcessing: false,
      pool,
    };

    await processChunk(deps, chunk);

    // Query stage_results
    const stageRes = await pool.query<{ stage: string; status: string; pipeline: string }>(
      "SELECT stage, status, pipeline FROM stage_results WHERE campaign_id = $1 AND chunk_index = 1 ORDER BY id ASC",
      [campaignId],
    );
    const stagesLogged = stageRes.rows.map((r) => r.stage);
    assert.ok(stagesLogged.includes("transcribe"));
    assert.ok(stagesLogged.includes("scene"));
    assert.ok(stagesLogged.includes("prompt"));
    assert.ok(stagesLogged.includes("image"));
    assert.ok(stageRes.rows.every((r) => r.status === "ok"));

    // Query generation_costs
    const costRes = await pool.query<{ call_type: string; model: string; provider_cost_usd: string }>(
      "SELECT call_type, model, provider_cost_usd FROM generation_costs WHERE campaign_id = $1 AND chunk_index = 1 ORDER BY id ASC",
      [campaignId],
    );
    const costTypes = costRes.rows.map((r) => r.call_type);
    assert.ok(costTypes.includes("stt"));
    assert.ok(costTypes.includes("image"));
  });
});

test("characterization invariant 3b: retry after image failure resumes from image without re-transcribing or re-analyzing", async () => {
  await withSession(async ({ session, dirs, pool }) => {
    const chunk = session.createChunk(0, "/fake/chunk-001.wav");

    let transcribeCount = 0;
    let analystCount = 0;
    let imageCount = 0;

    const transcription: TranscriptionProvider = {
      async transcribe() {
        transcribeCount++;
        return { text: "We cast a glowing light spell.", model: "stt", costUsd: 0.001 };
      },
    };

    const llm: LLMProvider = {
      async complete(req) {
        if (req.jsonSchema?.name === "scene_analysis") {
          analystCount++;
          return analystJson(true);
        }
        if (req.jsonSchema?.name === "visual_direction") return writerJson();
        throw new Error("Unexpected LLM call");
      },
    };

    const image: ImageProvider = {
      async generateImage() {
        imageCount++;
        if (imageCount === 1) {
          throw new Error("Transient image provider network timeout");
        }
        return { imageBuffer: Buffer.from("recovered-image"), mimeType: "image/png", model: "img", costUsd: 0.02 };
      },
    };

    const deps: ChunkProcessorDeps = {
      transcription,
      llm,
      image,
      session,
      dirs,
      campaign: basicCampaign,
      deleteAudioAfterProcessing: false,
      pool,
    };

    // First attempt -> fails at image
    await processChunk(deps, chunk);
    let chunkState = session.getChunk(chunk.id)!;
    assert.equal(chunkState.status, "FAILED");
    assert.ok(chunkState.error?.includes("GENERATING_IMAGE"));
    assert.equal(transcribeCount, 1);
    assert.equal(analystCount, 1);
    assert.equal(imageCount, 1);

    // Second attempt (retry) -> resumes at image
    await processChunk(deps, chunkState);
    chunkState = session.getChunk(chunk.id)!;
    assert.equal(chunkState.status, "DONE");
    assert.ok(chunkState.imagePath);
    assert.equal(transcribeCount, 1, "Must NOT re-transcribe on retry");
    assert.equal(analystCount, 1, "Must NOT re-analyze on retry");
    assert.equal(imageCount, 2, "Image stage must re-run on retry");
  });
});
