import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { processChunk, type ChunkProcessorDeps, type CampaignSceneSource } from "./chunk-processor.js";
import { SessionManager, sessionDirs } from "../session/session-manager.js";
import type { TranscriptionProvider } from "../transcription/provider.js";
import type { LLMProvider, LLMCompletionRequest } from "../llm/provider.js";
import type { ImageProvider } from "../image/provider.js";
import { testPool } from "../testing/test-db.js";
import { CampaignManager } from "../campaign/campaign-manager.js";
import { BillingLedger, InsufficientBalanceError } from "../billing/ledger.js";
import { createEdition } from "../identity/edition.js";

function analystJson(generateImage: boolean, overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    summary: "Something happened.",
    current_scene: {
      location: "Cave",
      description: "A dark cave.",
      characters_present: [{ name: "Fighter", present: true, form: null, condition: null, current_action: "raises a torch" }],
      important_visual_elements: [],
    },
    generate_image: generateImage,
    reason: generateImage ? "New location" : "No visual change",
    ...overrides,
  });
}

function writerJson(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    shot: "Wide shot inside a glowing cave",
    environment: "",
    lighting_mood: "",
    characters: [{ name: "Fighter", action: "raises a torch", pose: null, form: null }],
    focal_element: null,
    ...overrides,
  });
}

/**
 * Fake LLM that answers the analyst call (Call A) and the prompt-writer call
 * (Call B) differently, keyed on the strict JSON schema name each call sends.
 */
function twoCallLlm(analyst: string | (() => string), writer: string | (() => string) = writerJson()): LLMProvider & { requests: LLMCompletionRequest[] } {
  const requests: LLMCompletionRequest[] = [];
  return {
    requests,
    async complete(req) {
      requests.push(req);
      const pick = req.jsonSchema?.name === "visual_direction" ? writer : analyst;
      return typeof pick === "function" ? pick() : pick;
    },
  };
}

const CAMPAIGN_NAME = "test-campaign";

const campaignWithoutPhoto: CampaignSceneSource = {
  async getCampaign() {
    return { name: CAMPAIGN_NAME, characters: [] };
  },
  async getCampaignPhoto() {
    return undefined;
  },
};

// One real campaigns row is enough for every test in this file — sessions
// only need a valid FK target, and each test creates its own session.
let sharedCampaignId: string | undefined;

async function getCampaignId(): Promise<{ pool: Awaited<ReturnType<typeof testPool>>; campaignId: string }> {
  const pool = await testPool();
  if (!sharedCampaignId) {
    const dir = await mkdtemp(path.join(tmpdir(), "dnd-chunk-processor-campaign-"));
    const campaign = new CampaignManager(pool, dir);
    const created = await campaign.createCampaign("Chunk Processor Test");
    sharedCampaignId = created.id;
  }
  return { pool, campaignId: sharedCampaignId };
}

// startNew()/endSession() at the top of withSession race with each other
// across this file's concurrently-running tests via the one-live-recording-
// per-campaign invariant (ADR 0001 §4.1, all tests share sharedCampaignId).
// This queue serializes just that open/close pair; each test's own
// processChunk() calls still run fully in parallel.
let sessionSetupQueue: Promise<unknown> = Promise.resolve();
function serializeSessionSetup<T>(fn: () => Promise<T>): Promise<T> {
  const result = sessionSetupQueue.then(fn, fn);
  sessionSetupQueue = result.catch(() => undefined);
  return result;
}

async function withSession(fn: (ctx: { session: SessionManager; dirs: ReturnType<typeof sessionDirs>; CAMPAIGN: string; campaignsDir: string }) => Promise<void>) {
  const base = await mkdtemp(path.join(tmpdir(), "dnd-test-"));
  const { pool, campaignId } = await getCampaignId();
  const session = new SessionManager(pool, base, 10);
  await serializeSessionSetup(async () => {
    await session.startNew(campaignId, 10);
    session.endSession("test setup: not exercising session lifecycle");
    await session.flush();
  });
  const dirs = sessionDirs(base, campaignId, session.sessionId!);
  try {
    await fn({ session, dirs, CAMPAIGN: campaignId, campaignsDir: base });
  } finally {
    await session.flush();
    await rm(base, { recursive: true, force: true });
  }
}

test("successful pipeline without image generation marks chunk DONE and skips the prompt-writer call", async () => {
  await withSession(async ({ session, dirs }) => {
    const chunk = session.createChunk(0, "/fake/chunk-001.wav");

    const transcription: TranscriptionProvider = {
      async transcribe() {
        return { text: "The party talks about strategy." };
      },
    };
    const llm = twoCallLlm(analystJson(false), () => {
      throw new Error("prompt writer must not run when no image is wanted");
    });
    const image: ImageProvider = {
      async generateImage() {
        throw new Error("should not be called");
      },
    };

    const deps: ChunkProcessorDeps = { transcription, llm, image, session, dirs, campaign: campaignWithoutPhoto, deleteAudioAfterProcessing: false };
    await processChunk(deps, chunk);

    const final = session.getChunk(chunk.id)!;
    assert.equal(final.status, "DONE");
    assert.ok(final.transcriptPath?.endsWith("chunk-001.txt"));
    assert.equal(llm.requests.length, 1);
    assert.equal(llm.requests[0].jsonSchema?.name, "scene_analysis");
    assert.equal(final.analysis?.promptVersion?.startsWith("analyst@"), true);
    assert.equal(session.snapshot().imageGenStatus, "IDLE");
  });
});

/**
 * F3 (code review repro.test.mts R3): a chunk whose
 * transcript_key is already persisted (STT already ran, already billed)
 * must not re-run STT just because this call's object-store read of the
 * transcript text failed — the guard used to be `if (!chunk.transcript)`,
 * which can't distinguish "never transcribed" from "transcribed, file
 * unreadable right now".
 */
test("F3: a chunk with a persisted transcriptPath but no in-memory transcript (object-store read failed) is marked FAILED/retryable, not re-transcribed", async () => {
  await withSession(async ({ session, dirs }) => {
    const chunk = session.createChunk(0, "/fake/chunk-001.wav");
    // Simulate the exact post-restart state repro.test.mts R3 exercises:
    // transcript_key was persisted by an earlier run, but the in-memory
    // `transcript` field didn't get rehydrated (the object-store read
    // failed in loadSessionRow's .catch(() => undefined)).
    session.updateChunk(chunk.id, { transcriptPath: "/fake/transcripts/chunk-001.txt", transcript: undefined });

    let sttCalls = 0;
    const transcription: TranscriptionProvider = {
      async transcribe() {
        sttCalls++;
        return { text: "must not be reached" };
      },
    };
    const llm = twoCallLlm(analystJson(false));
    const image: ImageProvider = { async generateImage() { throw new Error("should not be called"); } };

    const deps: ChunkProcessorDeps = { transcription, llm, image, session, dirs, campaign: campaignWithoutPhoto, deleteAudioAfterProcessing: false };
    await processChunk(deps, session.getChunk(chunk.id)!);

    assert.equal(sttCalls, 0, "STT must not be re-run for a chunk that already has a persisted transcript_key");
    const final = session.getChunk(chunk.id)!;
    assert.equal(final.status, "FAILED");
    assert.match(final.error ?? "", /could not be read/);
  });
});

test("story does not hold up image generation and its failure leaves a completed image intact", async () => {
  await withSession(async ({ session, dirs }) => {
    const chunk = session.createChunk(0, "/fake/chunk-001.wav");
    let rejectStory!: (reason: Error) => void;
    let imageStarted!: () => void;
    const imageStartedPromise = new Promise<void>((resolve) => { imageStarted = resolve; });
    const llm: LLMProvider = { async complete(req) {
      if (req.jsonSchema?.name === "chunk_story") return new Promise<string>((_, reject) => { rejectStory = reject; });
      if (req.jsonSchema?.name === "visual_direction") return writerJson();
      return analystJson(true);
    } };
    const deps: ChunkProcessorDeps = {
      transcription: { async transcribe() { return { text: "[00:01] Speaker 0: Tobin enters the cave." }; } },
      llm, image: { async generateImage() { imageStarted(); return { imageBuffer: Buffer.from("fake-png"), mimeType: "image/png" }; } },
      session, dirs, campaign: campaignWithoutPhoto, deleteAudioAfterProcessing: false,
      getModels: () => ({ story: "google/gemini-3.1-flash-lite" }),
    };
    const processing = processChunk(deps, chunk);
    await imageStartedPromise;
    assert.equal(session.getChunk(chunk.id)?.status, "GENERATING_IMAGE");
    for (let i = 0; i < 100 && session.getChunk(chunk.id)?.status !== "DONE"; i++) await new Promise<void>((resolve) => setTimeout(resolve, 5));
    assert.equal(session.getChunk(chunk.id)?.status, "DONE");
    rejectStory(new Error("story provider down"));
    await processing;
    assert.equal(session.getChunk(chunk.id)?.status, "DONE");
  });
});

test("processChunk skips regenerating the image when the chunk is already DONE with an image — redelivery of the same pg-boss job doesn't re-run (and re-bill) a completed chunk's image stage", async () => {
  await withSession(async ({ session, dirs }) => {
    const chunk = session.createChunk(0, "/fake/chunk-001.wav");

    const transcription: TranscriptionProvider = {
      async transcribe() {
        return { text: "The party talks about strategy." };
      },
    };
    const llm = twoCallLlm(analystJson(true));
    let imageCalls = 0;
    const image: ImageProvider = {
      async generateImage() {
        imageCalls++;
        return { imageBuffer: Buffer.from("fake-png-bytes"), mimeType: "image/png" };
      },
    };

    const deps: ChunkProcessorDeps = { transcription, llm, image, session, dirs, campaign: campaignWithoutPhoto, deleteAudioAfterProcessing: false };
    await processChunk(deps, chunk);
    assert.equal(session.getChunk(chunk.id)!.status, "DONE");
    assert.ok(session.getChunk(chunk.id)!.imagePath);
    assert.equal(imageCalls, 1);

    // A second delivery of the identical job (the `chunk` argument is the
    // stale pre-processing snapshot, same as a redelivered pg-boss payload
    // would carry) must not regenerate the image.
    await processChunk(deps, chunk);
    assert.equal(imageCalls, 1, "image generation must not run again for a chunk already DONE with an image");
  });
});

test("processChunk records one images passport row per generated scene image, and does not double-write on a redelivered job", async () => {
  await withSession(async ({ session, dirs, CAMPAIGN, campaignsDir }) => {
    const { pool } = await getCampaignId();
    const chunk = session.createChunk(0, "/fake/chunk-001.wav");

    const transcription: TranscriptionProvider = {
      async transcribe() {
        return { text: "The party talks about strategy." };
      },
    };
    const llm = twoCallLlm(analystJson(true));
    const image: ImageProvider = {
      async generateImage() {
        return { imageBuffer: Buffer.from("fake-png-bytes"), mimeType: "image/png", model: "bytedance-seed/seedream-5-0-lite", costUsd: 0.01 };
      },
    };

    const deps: ChunkProcessorDeps = { transcription, llm, image, session, dirs, campaignsDir, campaign: campaignWithoutPhoto, deleteAudioAfterProcessing: false, pool };
    await processChunk(deps, chunk);
    // recordImage() is fire-and-forget (never blocks the pipeline) — give its write a moment to land.
    await new Promise((r) => setTimeout(r, 200));

    const rows = await pool.query("SELECT model, kind, source, seed FROM images WHERE campaign_id = $1 AND session_id = $2 AND chunk_index = 0", [CAMPAIGN, session.dbSessionId]);
    assert.equal(rows.rows.length, 1, "exactly one images row for this chunk's scene generation");
    assert.equal(rows.rows[0].model, "bytedance-seed/seedream-5-0-lite");
    assert.equal(rows.rows[0].kind, "scene");
    assert.equal(rows.rows[0].source, "generated");
    assert.equal(Number(rows.rows[0].seed), session.getImageSeed());

    // Redelivery of the same already-DONE chunk must not write a second passport row.
    await processChunk(deps, chunk);
    await new Promise((r) => setTimeout(r, 200));
    const rowsAfterRedelivery = await pool.query("SELECT id FROM images WHERE campaign_id = $1 AND session_id = $2 AND chunk_index = 0", [CAMPAIGN, session.dbSessionId]);
    assert.equal(rowsAfterRedelivery.rows.length, 1, "redelivery must not double-write the images passport");
  });
});

test("deleteAudioAfterProcessing=true removes the chunk's audio file once transcription succeeds", async () => {
  await withSession(async ({ session, dirs }) => {
    const audioPath = path.join(dirs.audio, "chunk-001.wav");
    await mkdir(dirs.audio, { recursive: true });
    await writeFile(audioPath, "fake audio bytes");
    const chunk = session.createChunk(0, audioPath);

    const transcription: TranscriptionProvider = {
      async transcribe() {
        return { text: "The party talks about strategy." };
      },
    };
    const llm = twoCallLlm(analystJson(false));
    const image: ImageProvider = {
      async generateImage() {
        throw new Error("should not be called");
      },
    };

    const deps: ChunkProcessorDeps = { transcription, llm, image, session, dirs, campaign: campaignWithoutPhoto, deleteAudioAfterProcessing: true, getMinChunkSeconds: () => 0 };
    await processChunk(deps, chunk);

    assert.equal(session.getChunk(chunk.id)!.status, "DONE");
    await assert.rejects(() => readFile(audioPath), /ENOENT/);
  });
});

test("deleteAudioAfterProcessing=true keeps the audio file when transcription fails (retry needs the source)", async () => {
  await withSession(async ({ session, dirs }) => {
    const audioPath = path.join(dirs.audio, "chunk-001.wav");
    await mkdir(dirs.audio, { recursive: true });
    await writeFile(audioPath, "fake audio bytes");
    const chunk = session.createChunk(0, audioPath);

    const transcription: TranscriptionProvider = {
      async transcribe() {
        throw new Error("transcription API down");
      },
    };
    const llm = twoCallLlm(analystJson(false));
    const image: ImageProvider = {
      async generateImage() {
        throw new Error("should not be called");
      },
    };

    const deps: ChunkProcessorDeps = { transcription, llm, image, session, dirs, campaign: campaignWithoutPhoto, deleteAudioAfterProcessing: true, getMinChunkSeconds: () => 0 };
    await processChunk(deps, chunk);

    assert.equal(session.getChunk(chunk.id)!.status, "FAILED");
    await assert.doesNotReject(() => readFile(audioPath));
  });
});


test("campaign language reaches transcription and preserves a recorded code-switched response", async () => {
  await withSession(async ({ session, dirs }) => {
    const chunk = session.createChunk(0, "/fake/chunk-001.webm");
    // Intentional Cyrillic: proves a recorded code-switched (Russian + English) transcript is preserved verbatim.
    const recordedResponse = "Мы заходим в dungeon, и ranger casts Magic Missile.";
    const transcription: TranscriptionProvider = {
      async transcribe(req) {
        assert.equal(req.language, "ru");
        return { text: recordedResponse };
      },
    };
    const llm = twoCallLlm(analystJson(false));
    const image: ImageProvider = { async generateImage() { throw new Error("should not be called"); } };
    await processChunk({ transcription, llm, image, session, dirs, campaign: campaignWithoutPhoto, deleteAudioAfterProcessing: false }, chunk);

    assert.equal(session.getChunk(chunk.id)?.transcript, recordedResponse);
    assert.match(llm.requests[0].user, /dungeon, и ranger casts Magic Missile/);
  });
});

test("changing the campaign language mid-session reaches the very next analyst call, ignoring the session's recorded language", async () => {
  await withSession(async ({ session, dirs }) => {
    const chunk1 = session.createChunk(0, "/fake/chunk-001.wav");
    const transcription: TranscriptionProvider = { async transcribe() { return { text: "The party discusses strategy." }; } };
    const image: ImageProvider = { async generateImage() { throw new Error("should not be called"); } };
    // The session's own `language` column is set once at recording start
    // (see startNew) and never updated afterwards — this test proves the
    // analyst call doesn't fall back to it once a campaign language is known.
    assert.equal(session.getLanguage(), undefined);

    let campaignLanguage = "ru";
    const campaign: CampaignSceneSource = {
      async getCampaign() { return { name: CAMPAIGN_NAME, characters: [], language: campaignLanguage }; },
      async getCampaignPhoto() { return undefined; },
    };

    const llm1 = twoCallLlm(analystJson(false));
    await processChunk({ transcription, llm: llm1, image, session, dirs, campaign, deleteAudioAfterProcessing: false }, chunk1);
    assert.match(llm1.requests[0].user, /SESSION LANGUAGE: ru/);

    campaignLanguage = "en";
    const chunk2 = session.createChunk(1, "/fake/chunk-002.wav");
    const llm2 = twoCallLlm(analystJson(false));
    await processChunk({ transcription, llm: llm2, image, session, dirs, campaign, deleteAudioAfterProcessing: false }, chunk2);
    assert.match(llm2.requests[0].user, /SESSION LANGUAGE: en/);
  });
});

test("diarized transcription persists the speaker-labeled text and raw segments next to it", async () => {
  await withSession(async ({ session, dirs }) => {
    const chunk = session.createChunk(0, "/fake/chunk-001.webm");
    const segments = [
      { start: 1.2, end: 4.0, text: "The orcs charge.", speaker: 0 },
      { start: 4.5, end: 6.0, text: "I draw my sword.", speaker: 1 },
    ];
    const transcription: TranscriptionProvider = {
      async transcribe(req) {
        assert.equal(req.format, "webm");
        return { text: "[00:01] Speaker 0: The orcs charge.\n[00:05] Speaker 1: I draw my sword.", segments };
      },
    };
    let seenTranscript = "";
    const llm: LLMProvider = { async complete(req) { seenTranscript = req.user; return analystJson(false); } };
    const image: ImageProvider = { async generateImage() { throw new Error("should not be called"); } };

    const deps: ChunkProcessorDeps = { transcription, llm, image, session, dirs, campaign: campaignWithoutPhoto, deleteAudioAfterProcessing: false };
    await processChunk(deps, chunk);

    const final = session.getChunk(chunk.id)!;
    assert.equal(final.status, "DONE");
    assert.equal(await readFile(final.transcriptPath!, "utf-8"), "[00:01] Speaker 0: The orcs charge.\n[00:05] Speaker 1: I draw my sword.");
    assert.deepEqual(JSON.parse(await readFile(path.join(dirs.transcripts, "chunk-001.segments.json"), "utf-8")), segments);
    // The analyst sees the speaker-labeled form, never a raw blob.
    assert.match(seenTranscript, /Speaker 1: I draw my sword/);
  });
});

test("scene change triggers the prompt writer (which never sees the transcript) then image generation and updates TV state", async () => {
  await withSession(async ({ session, dirs, CAMPAIGN }) => {
    const chunk = session.createChunk(0, "/fake/chunk-001.wav");

    const transcription: TranscriptionProvider = { async transcribe() { return { text: "They enter a glowing cave, covered in gore." }; } };
    const llm = twoCallLlm(analystJson(true), writerJson({ shot: "A cinematic cave scene" }));
    let generatedRequest: Parameters<ImageProvider["generateImage"]>[0] | undefined;
    const image: ImageProvider = {
      async generateImage(request) {
        generatedRequest = request;
        return { imageBuffer: Buffer.from("fake-png-bytes"), mimeType: "image/png" };
      },
    };
    const campaignWithPhoto: CampaignSceneSource = {
      async getCampaign() { return { name: CAMPAIGN_NAME, characters: [] }; },
      async getCampaignPhoto() { return { path: "/tmp/campaign-photo.png", mimeType: "image/png" }; },
    };

    const deps: ChunkProcessorDeps = {
      transcription, llm, image, session, dirs, campaign: campaignWithPhoto, deleteAudioAfterProcessing: false,
      getModels: () => ({ analyst: "model-a", promptWriter: "model-b" }),
    };
    await processChunk(deps, chunk);

    const final = session.getChunk(chunk.id)!;
    assert.equal(final.status, "DONE");
    assert.ok(final.imagePath?.endsWith("chunk-001.png"));
    assert.equal(generatedRequest?.aspectRatio, "16:9");
    assert.deepEqual(generatedRequest?.referenceImages, []);
    // Variant B keeps the campaign photo out of untyped scene identity inputs.
    assert.equal(
      generatedRequest?.prompt,
      "A live-action film still.\n\nA pre-industrial medieval dark-fantasy world: torchlight, lanterns and candles; wood, stone, iron and leather.\n\nScene: A cinematic cave scene.\n\nStyle: a frame from a live-action fantasy feature film, shot on an ARRI Alexa with a 40mm anamorphic lens at T2.8. Shallow depth of field: the main subject in crisp focus, the background falling off into soft focus with oval bokeh. Motivated light from one main source with soft falloff and deep natural shadows, light haze in the air. Kodak Vision3 500T film look: fine grain, gentle contrast, desaturated earthy palette with cool shadows and warm skin tones. Real skin with pores and imperfections, worn fabric, scuffed leather and dented metal, a practical physical set.",
    );
    assert.equal(final.composedImagePrompt, generatedRequest?.prompt, "the exact prompt sent to the image model is persisted on the chunk");
    assert.equal(session.snapshot().imageGenStatus, "COMPLETE");
    assert.equal(session.snapshot().currentImageUrl, `/media/${CAMPAIGN}/sessions/${session.sessionId}/images/chunk-001.png`);

    assert.equal(llm.requests.length, 2);
    const [a, b] = llm.requests;
    assert.equal(a.model, "model-a");
    assert.equal(a.temperature, 0.2);
    assert.match(a.user, /covered in gore/);
    assert.match(a.system, /blood on blades and armour/);
    assert.match(a.system, /dismemberment/i);
    assert.doesNotMatch(a.system, /Keep current_scene free of gore: no blood/);
    assert.equal(b.model, "model-b");
    assert.equal(b.temperature, 0.5);
    assert.equal(b.jsonSchema?.name, "visual_direction");
    assert.doesNotMatch(b.user, /covered in gore|glowing cave/, "prompt writer must never see the transcript");
    assert.doesNotMatch(b.system, /transcript of/i);
    assert.match(b.system, /blood on blades and armour/);
    assert.match(b.system, /gore remain forbidden/);
    assert.equal(final.analysis?.promptVersion, "analyst@9,writer@4");
    assert.deepEqual(final.analysis?.models, { analyst: "model-a", promptWriter: "model-b" });
    assert.deepEqual(final.analysis?.character_actions, [{ name: "Fighter", action: "raises a torch" }]);
  });
});

test("a recapCaption on the analyst response is persisted onto the chunk with its language and timestamp, alongside the image", async () => {
  await withSession(async ({ session, dirs }) => {
    const chunk = session.createChunk(0, "/fake/chunk-001.wav");

    const transcription: TranscriptionProvider = { async transcribe() { return { text: "They enter a glowing cave." }; } };
    const llm = twoCallLlm(
      analystJson(true, { recapCaption: "Tobin was the first to enter the glowing cave." }),
      writerJson(),
    );
    const image: ImageProvider = {
      async generateImage() {
        return { imageBuffer: Buffer.from("fake-png-bytes"), mimeType: "image/png" };
      },
    };

    const deps: ChunkProcessorDeps = { transcription, llm, image, session, dirs, campaign: campaignWithoutPhoto, deleteAudioAfterProcessing: false };
    await processChunk(deps, chunk);

    const final = session.getChunk(chunk.id)!;
    assert.equal(final.recapCaption, "Tobin was the first to enter the glowing cave.");
    assert.ok(final.recapCaptionGeneratedAt);
    assert.ok(final.imagePath, "the caption rides the same call that produced the image");
  });
});

test("a failed image generation does not persist its recapCaption without an image", async () => {
  await withSession(async ({ session, dirs }) => {
    const chunk = session.createChunk(0, "/fake/chunk-001.wav");
    const transcription: TranscriptionProvider = { async transcribe() { return { text: "They enter a cave." }; } };
    const llm = twoCallLlm(analystJson(true, { recapCaption: "A caption without a picture." }), writerJson());
    const image: ImageProvider = { async generateImage() { throw new Error("image provider failed"); } };
    const deps: ChunkProcessorDeps = { transcription, llm, image, session, dirs, campaign: campaignWithoutPhoto, deleteAudioAfterProcessing: false };
    await processChunk(deps, chunk);
    const final = session.getChunk(chunk.id)!;
    assert.equal(final.status, "FAILED");
    assert.equal(final.recapCaption, undefined);
  });
});

test("no recapCaption is persisted when generate_image is false, even if the model returned one", async () => {
  await withSession(async ({ session, dirs }) => {
    const chunk = session.createChunk(0, "/fake/chunk-001.wav");
    const transcription: TranscriptionProvider = { async transcribe() { return { text: "Nothing much happens." }; } };
    const llm = twoCallLlm(analystJson(false, { recapCaption: "Stray caption on a no-image decision." }), () => {
      throw new Error("prompt writer must not run when no image is wanted");
    });
    const image: ImageProvider = { async generateImage() { throw new Error("should not be called"); } };
    const deps: ChunkProcessorDeps = { transcription, llm, image, session, dirs, campaign: campaignWithoutPhoto, deleteAudioAfterProcessing: false };
    await processChunk(deps, chunk);
    assert.equal(session.getChunk(chunk.id)!.recapCaption, undefined);
  });
});

test("campaign stylePrompt opens the composed image prompt and visual cards are inserted for present characters", async () => {
  await withSession(async ({ session, dirs }) => {
    const chunk = session.createChunk(0, "/fake/chunk-001.wav");

    const transcription: TranscriptionProvider = { async transcribe() { return { text: "They enter a glowing cave." }; } };
    const llm = twoCallLlm(
      JSON.stringify({
        summary: "s",
        current_scene: {
          location: "Cave",
          description: "d",
          characters_present: [
            { name: "Fighter", present: true, form: null, condition: null, current_action: null },
            { name: "Wizard", present: false, form: null, condition: null, current_action: null },
          ],
          important_visual_elements: [],
        },
        generate_image: true,
        reason: "r",
      }),
      writerJson({ shot: "Wide shot inside a glowing cave.", characters: [{ name: "Fighter", action: "raises a torch", pose: null, form: null, position: "left" }] }),
    );
    let generatedRequest: Parameters<ImageProvider["generateImage"]>[0] | undefined;
    const image: ImageProvider = {
      async generateImage(request) {
        generatedRequest = request;
        return { imageBuffer: Buffer.from("fake-png-bytes"), mimeType: "image/png" };
      },
    };
    const campaignWithStyle: CampaignSceneSource = {
      async getCampaign() {
        return {
          name: CAMPAIGN_NAME,
          stylePresetId: "custom",
          styleCustomText: "Photorealistic cinematic fantasy film still.",
          characters: [
            { name: "Fighter", description: "grumpy", visual: "Human man, short grey hair, plate armour", referencePosition: "left" },
            { name: "Wizard", description: "absent this time", visual: "Elf woman, silver robes", referencePosition: "right" },
          ],
        };
      },
      async getCampaignPhoto() { return undefined; },
    };

    const deps: ChunkProcessorDeps = { transcription, llm, image, session, dirs, campaign: campaignWithStyle, deleteAudioAfterProcessing: false };
    await processChunk(deps, chunk);

    assert.equal(session.getChunk(chunk.id)!.status, "DONE");
    const prompt = generatedRequest?.prompt ?? "";
    assert.ok(prompt.startsWith("A pre-industrial medieval dark-fantasy world: torchlight, lanterns and candles; wood, stone, iron and leather.\n\nScene: Wide shot inside a glowing cave."), prompt);
    assert.match(prompt, /On the left: Human man, short grey hair, plate armour\. Raises a torch\./);
    assert.doesNotMatch(prompt, /Wizard/, "characters with present=false are left out");
    assert.doesNotMatch(prompt, /reference photo/, "no reference instruction without a photo");
    // The prompt writer was told only about present characters.
    assert.match(llm.requests[1].user, /Fighter/);
    assert.doesNotMatch(llm.requests[1].user, /Wizard/);
  });
});

test("transcription failure marks chunk FAILED, does not crash, and preserves error", async () => {
  await withSession(async ({ session, dirs }) => {
    const chunk = session.createChunk(0, "/fake/chunk-001.wav");

    const transcription: TranscriptionProvider = {
      async transcribe() {
        throw new Error("network down");
      },
    };
    const llm: LLMProvider = { async complete() { throw new Error("should not be called"); } };
    const image: ImageProvider = { async generateImage() { throw new Error("should not be called"); } };

    const deps: ChunkProcessorDeps = { transcription, llm, image, session, dirs, campaign: campaignWithoutPhoto, deleteAudioAfterProcessing: false };
    await processChunk(deps, chunk);

    const final = session.getChunk(chunk.id)!;
    assert.equal(final.status, "FAILED");
    assert.match(final.error ?? "", /network down/);
    assert.equal(session.snapshot().errors.length, 1);
  });
});

test("silent-chunk guard: a too-short chunk is DONE with skipReason, no transcription/LLM call, reason visible in the snapshot", async () => {
  await withSession(async ({ session, dirs }) => {
    const audioPath = path.join(dirs.audio, "chunk-001.webm");
    await writeFile(audioPath, Buffer.alloc(50_000, 1));
    const chunk = session.createChunk(0, audioPath);

    const transcription: TranscriptionProvider = { async transcribe() { throw new Error("transcription must not run for a skipped chunk"); } };
    const llm: LLMProvider = { async complete() { throw new Error("should not be called"); } };
    const image: ImageProvider = { async generateImage() { throw new Error("should not be called"); } };

    const deps: ChunkProcessorDeps = {
      transcription, llm, image, session, dirs, campaign: campaignWithoutPhoto, deleteAudioAfterProcessing: false,
      probeAudioDuration: async () => 4.5,
    };
    await processChunk(deps, chunk);

    const final = session.getChunk(chunk.id)!;
    assert.equal(final.status, "DONE");
    assert.equal(final.skipReason, "skipped: silent/too short");
    assert.equal(final.error, undefined);
    assert.equal(final.transcript, undefined);
    assert.equal(final.analysis, undefined);
    const snap = session.snapshot();
    assert.equal(snap.status, "READY");
    assert.equal(snap.chunks[0].reason, "skipped: silent/too short");
    assert.equal(snap.errors.length, 0);
  });
});

test("silent-chunk guard: settings.minChunkSeconds is honoured (a 20 s chunk passes at 8, is skipped at 30)", async () => {
  await withSession(async ({ session, dirs }) => {
    const audioPath = path.join(dirs.audio, "chunk-001.webm");
    await writeFile(audioPath, Buffer.alloc(320_000, 1));
    let calls = 0;
    const transcription: TranscriptionProvider = { async transcribe() { calls++; return { text: "The party talks about strategy." }; } };
    const llm = twoCallLlm(analystJson(false));
    const image: ImageProvider = { async generateImage() { throw new Error("should not be called"); } };
    const base: ChunkProcessorDeps = {
      transcription, llm, image, session, dirs, campaign: campaignWithoutPhoto, deleteAudioAfterProcessing: false,
      probeAudioDuration: async () => 20,
    };

    const first = session.createChunk(0, audioPath);
    await processChunk({ ...base, getMinChunkSeconds: () => 30 }, first);
    assert.equal(session.getChunk(first.id)!.skipReason, "skipped: silent/too short");
    assert.equal(calls, 0);

    const second = session.createChunk(1, audioPath);
    await processChunk({ ...base, getMinChunkSeconds: () => 8 }, second);
    assert.equal(session.getChunk(second.id)!.skipReason, undefined);
    assert.equal(session.getChunk(second.id)!.status, "DONE");
    assert.equal(calls, 1);
  });
});

test("silent-chunk guard: an (almost) empty transcript is saved but analysis is skipped", async () => {
  await withSession(async ({ session, dirs }) => {
    const chunk = session.createChunk(0, "/fake/chunk-001.webm");
    const transcription: TranscriptionProvider = {
      async transcribe() {
        // mai-transcribe-2 on near-silence: no segments, a couple of words.
        return { text: "Uh-huh.", segments: undefined };
      },
    };
    const llm: LLMProvider = { async complete() { throw new Error("analyst must not run on an empty transcript"); } };
    const image: ImageProvider = { async generateImage() { throw new Error("should not be called"); } };

    const deps: ChunkProcessorDeps = { transcription, llm, image, session, dirs, campaign: campaignWithoutPhoto, deleteAudioAfterProcessing: false };
    await processChunk(deps, chunk);

    const final = session.getChunk(chunk.id)!;
    assert.equal(final.status, "DONE");
    assert.equal(final.skipReason, "skipped: silent/too short");
    assert.equal(final.transcript, "Uh-huh.");
    assert.equal(await readFile(path.join(dirs.transcripts, "chunk-001.txt"), "utf-8"), "Uh-huh.");
    assert.equal(final.analysis, undefined);
  });
});

test("silent-chunk guard: retrying a skipped chunk re-runs the guard and clears skipReason when it now passes", async () => {
  await withSession(async ({ session, dirs }) => {
    const audioPath = path.join(dirs.audio, "chunk-001.webm");
    await writeFile(audioPath, Buffer.alloc(320_000, 1));
    const chunk = session.createChunk(0, audioPath);
    const transcription: TranscriptionProvider = { async transcribe() { return { text: "The party talks about strategy." }; } };
    const llm = twoCallLlm(analystJson(false));
    const image: ImageProvider = { async generateImage() { throw new Error("should not be called"); } };
    const base: ChunkProcessorDeps = { transcription, llm, image, session, dirs, campaign: campaignWithoutPhoto, deleteAudioAfterProcessing: false };

    await processChunk({ ...base, probeAudioDuration: async () => 3 }, chunk);
    assert.equal(session.getChunk(chunk.id)!.skipReason, "skipped: silent/too short");

    await processChunk({ ...base, probeAudioDuration: async () => 20 }, session.getChunk(chunk.id)!);
    const final = session.getChunk(chunk.id)!;
    assert.equal(final.skipReason, undefined);
    assert.equal(final.analysis?.reason, "No visual change");
    assert.equal(session.snapshot().chunks[0].reason, "No visual change");
  });
});

test("analyst returning a malformed/non-JSON response recovers via lenient coercion instead of failing the chunk", async () => {
  await withSession(async ({ session, dirs }) => {
    const chunk = session.createChunk(0, "/fake/chunk-001.wav");
    const transcription: TranscriptionProvider = { async transcribe() { return { text: "The party talks about strategy." }; } };
    const llm: LLMProvider = { async complete() { return "this is not valid JSON at all {{{"; } };
    const image: ImageProvider = { async generateImage() { throw new Error("should not be called"); } };

    const deps: ChunkProcessorDeps = { transcription, llm, image, session, dirs, campaign: campaignWithoutPhoto, deleteAudioAfterProcessing: false };
    await processChunk(deps, chunk);

    const final = session.getChunk(chunk.id)!;
    // structured-repair's lenientCoerce fills in a defensible "no image, flag it" shape for a
    // fully-malformed analyst response, so the chunk completes rather than failing the session
    // over a recoverable LLM hiccup.
    assert.equal(final.status, "DONE");
    assert.match(final.analysis?.summary ?? "", /analysis incomplete/);
    assert.equal(final.analysis?.generate_image, false); // never spends a paid image call on an under-specified scene
    assert.equal(session.snapshot().status, "READY");
  });
});

test("image generation failure keeps the previous image and marks FAILED", async () => {
  await withSession(async ({ session, dirs, CAMPAIGN }) => {
    session.setCurrentImage(`/media/${CAMPAIGN}/sessions/${session.sessionId}/images/old.png`, path.join(dirs.images, "old.png"), "an old scene");
    const chunk = session.createChunk(1, "/fake/chunk-002.wav");

    const transcription: TranscriptionProvider = { async transcribe() { return { text: "A dragon appears!" }; } };
    const llm = twoCallLlm(analystJson(true));
    const image: ImageProvider = { async generateImage() { throw new Error("image API down"); } };

    const deps: ChunkProcessorDeps = { transcription, llm, image, session, dirs, campaign: campaignWithoutPhoto, deleteAudioAfterProcessing: false };
    await processChunk(deps, chunk);

    const final = session.getChunk(chunk.id)!;
    assert.equal(final.status, "FAILED");
    assert.equal(session.snapshot().imageGenStatus, "FAILED");
    // previous image is untouched
    assert.equal(session.snapshot().currentImageUrl, `/media/${CAMPAIGN}/sessions/${session.sessionId}/images/old.png`);
  });
});

test("preventive sanitize rewrites gore and blood before the first image call when campaign blood is disabled", async () => {
  await withSession(async ({ session, dirs }) => {
    const chunk = session.createChunk(0, "/fake/chunk-004.wav");

    const graphicShot = "A blood-soaked battlefield strewn with corpses, gore and severed limbs, a brutal massacre lit by torchlight.";
    const transcription: TranscriptionProvider = { async transcribe() { return { text: "They strike down the last raider." }; } };
    const llm = twoCallLlm(
      analystJson(true, { current_scene: { location: "Battlefield", description: "The aftermath of a fierce clash.", characters_present: [], important_visual_elements: [] } }),
      writerJson({ shot: graphicShot, characters: [{ name: "Fighter", action: "wipes blood from his blade", pose: null, form: null, position: "left" }] }),
    );

    const seenPrompts: string[] = [];
    const image: ImageProvider = {
      async generateImage(request) {
        seenPrompts.push(request.prompt);
        return { imageBuffer: Buffer.from("fake-png-bytes"), mimeType: "image/png" };
      },
    };
    const campaign: CampaignSceneSource = {
      async getCampaign() { return { name: CAMPAIGN_NAME, allowBlood: false, characters: [{ name: "Fighter", description: "grumpy", visual: "Human man, plate armour" }] }; },
      async getCampaignPhoto() { return undefined; },
    };

    const deps: ChunkProcessorDeps = { transcription, llm, image, session, dirs, campaign, deleteAudioAfterProcessing: false };
    await processChunk(deps, chunk);

    const final = session.getChunk(chunk.id)!;
    assert.equal(final.status, "DONE");
    assert.equal(seenPrompts.length, 1, "a clean-on-first-try prompt needs exactly one image call");
    assert.doesNotMatch(seenPrompts[0], /blood|gore|corpses|severed limbs|brutal|massacre/i);
    assert.match(seenPrompts[0], /torchlight/, "atmosphere survives");
    assert.match(seenPrompts[0], /On the left: Human man, plate armour\. Wipes battle-worn marks from his blade\./, "line structure of the composed prompt is preserved");
    assert.equal(final.composedImagePrompt, seenPrompts[0], "the inspector shows the prompt actually sent");
    const warn = session.snapshot().logs.find((l) => l.message.startsWith("Preventive sanitize changed the image prompt for chunk-001"));
    assert.ok(warn, "replaced terms are logged for prompt-writer tuning");
    assert.equal(warn!.level, "warn");
    assert.match(warn!.message, /"blood-soaked", "corpses", "gore", "severed limbs", "brutal", "massacre", "blood"/);
  });
});

test("preventive sanitize is silent for an already-clean prompt", async () => {
  await withSession(async ({ session, dirs }) => {
    const chunk = session.createChunk(0, "/fake/chunk-001.wav");
    const transcription: TranscriptionProvider = { async transcribe() { return { text: "They enter the cave." }; } };
    const llm = twoCallLlm(analystJson(true), writerJson({ shot: "A fierce clash of blades in a torchlit hall." }));
    const image: ImageProvider = { async generateImage() { return { imageBuffer: Buffer.from("x"), mimeType: "image/png" }; } };
    const deps: ChunkProcessorDeps = { transcription, llm, image, session, dirs, campaign: campaignWithoutPhoto, deleteAudioAfterProcessing: false };
    await processChunk(deps, chunk);
    assert.equal(session.getChunk(chunk.id)!.status, "DONE");
    assert.ok(!session.snapshot().logs.some((l) => l.message.includes("Preventive sanitize")));
  });
});

test("a moderation 400 that survives the preventive pass is retried exactly once with the stricter tier — never more, no infinite loop", async () => {
  await withSession(async ({ session, dirs }) => {
    const chunk = session.createChunk(0, "/fake/chunk-005.wav");
    const transcription: TranscriptionProvider = { async transcribe() { return { text: "They enter the cave." }; } };
    const llm = twoCallLlm(
      analystJson(true, { current_scene: { location: "L", description: "D", characters_present: [], important_visual_elements: [] } }),
      // Blood is allowed on the first attempt; blood and violence verbs move to the one post-400 retry.
      writerJson({ shot: "A figure gushing blood kills the last raider beside a dead horse in a torchlit hall.", characters: [] }),
    );

    let calls = 0;
    const seenPrompts: string[] = [];
    const image: ImageProvider = {
      async generateImage(request) {
        calls++;
        seenPrompts.push(request.prompt);
        throw new Error("OpenRouter request failed (400): flagged for graphic violence.");
      },
    };

    const deps: ChunkProcessorDeps = { transcription, llm, image, session, dirs, campaign: campaignWithoutPhoto, deleteAudioAfterProcessing: false };
    await processChunk(deps, chunk);

    const final = session.getChunk(chunk.id)!;
    assert.equal(final.status, "FAILED");
    assert.equal(calls, 2, "must attempt exactly preventive prompt + one stricter retry, never more");
    assert.match(seenPrompts[0], /gushing blood kills the last raider beside a dead horse/, "allowed blood survives the first attempt");
    assert.doesNotMatch(seenPrompts[1], /\bblood\b|\bkills\b|\bdead\b/i, "retry strips blood and violence terms only after the moderation rejection");
    assert.match(final.error ?? "", /graphic violence/);
    assert.ok(session.snapshot().logs.some((l) => /retrying once with a stricter sanitize \(replaced: "gushing blood", "kills", "dead"\)/.test(l.message)));
  });
});

test("a clean prompt rejected by moderation is not retried with an identical prompt", async () => {
  await withSession(async ({ session, dirs }) => {
    const chunk = session.createChunk(0, "/fake/chunk-005.wav");
    const transcription: TranscriptionProvider = { async transcribe() { return { text: "They enter the cave." }; } };
    const llm = twoCallLlm(
      analystJson(true, { current_scene: { location: "L", description: "D", characters_present: [], important_visual_elements: [] } }),
      writerJson({ shot: "A dark hall.", characters: [] }),
    );
    let calls = 0;
    const image: ImageProvider = {
      async generateImage() {
        calls++;
        throw new Error("OpenRouter request failed (400): flagged for graphic violence.");
      },
    };
    const deps: ChunkProcessorDeps = { transcription, llm, image, session, dirs, campaign: campaignWithoutPhoto, deleteAudioAfterProcessing: false };
    await processChunk(deps, chunk);
    const final = session.getChunk(chunk.id)!;
    assert.equal(final.status, "FAILED");
    assert.equal(calls, 1);
    assert.match(final.error ?? "", /graphic violence/);
  });
});

test("dry-spell context reaches the analyst and is derived per chunk position (historical retry), with the setting from deps", async () => {
  await withSession(async ({ session, dirs }) => {
    const transcription: TranscriptionProvider = { async transcribe() { return { text: "They enter the cave." }; } };
    const image: ImageProvider = { async generateImage() { return { imageBuffer: Buffer.from("x"), mimeType: "image/png" }; } };

    // chunk-001 -> image at T0; chunk-002/003 -> no image; chunk-004 -> analysed 40 min later.
    const c1 = session.createChunk(0, "/fake/chunk-001.wav");
    const llm1 = twoCallLlm(analystJson(true));
    await processChunk({ transcription, llm: llm1, image, session, dirs, campaign: campaignWithoutPhoto, deleteAudioAfterProcessing: false }, c1);
    const t0 = Date.parse(session.getChunk(c1.id)!.completedAt!);
    const minutesLater = (m: number) => new Date(t0 + m * 60_000).toISOString();
    assert.doesNotMatch(llm1.requests[0].user, /DRY SPELL/);
    assert.match(llm1.requests[0].user, /No image has been generated yet this session\./);

    const c2 = session.createChunk(1, "/fake/chunk-002.wav");
    session.updateChunk(c2.id, { startedAt: minutesLater(10) });
    const llm2 = twoCallLlm(analystJson(false, { reason: "just haggling" }));
    await processChunk({ transcription, llm: llm2, image, session, dirs, campaign: campaignWithoutPhoto, deleteAudioAfterProcessing: false }, c2);
    assert.match(llm2.requests[0].user, /Minutes since the last generated image: 10\./);
    assert.match(llm2.requests[0].user, /Consecutive segments that ended with no new image: 0\./);
    assert.match(llm2.requests[0].user, /Dry-spell limit: 25 minutes \(not reached\)/);

    const c3 = session.createChunk(2, "/fake/chunk-003.wav");
    session.updateChunk(c3.id, { startedAt: minutesLater(20) });
    const llm3 = twoCallLlm(analystJson(false, { reason: "still planning" }));
    await processChunk({ transcription, llm: llm3, image, session, dirs, campaign: campaignWithoutPhoto, deleteAudioAfterProcessing: false }, c3);

    const c4 = session.createChunk(3, "/fake/chunk-004.wav");
    session.updateChunk(c4.id, { startedAt: minutesLater(40) });
    const llm4 = twoCallLlm(analystJson(true, { image_class: "new_moment", reason: "dry spell, new activity" }));
    await processChunk(
      { transcription, llm: llm4, image, session, dirs, campaign: campaignWithoutPhoto, deleteAudioAfterProcessing: false, getMaxMinutesWithoutImage: () => 30 },
      c4,
    );
    const u4 = llm4.requests[0].user;
    assert.match(u4, /Minutes since the last generated image: 40\./);
    assert.match(u4, /Consecutive segments that ended with no new image: 2\./);
    assert.match(u4, /- just haggling\n- still planning/);
    assert.match(u4, /DRY SPELL: .*40 minutes, longer than the 30-minute limit/);
    assert.equal(session.getChunk(c4.id)!.analysis?.image_class, "new_moment");
    assert.ok(session.snapshot().logs.some((l) => /Analysis for chunk-004: generate_image=true \(new_moment\), 40 min since last image, 2 no-image segment\(s\)/.test(l.message)));

    // Historical retry of chunk-003 after chunk-004 produced an image: its
    // numbers must be those of its own moment (20 min, 1 no-image segment),
    // not the live tail (which now has a fresh image, 0 minutes ago).
    session.updateChunk(c3.id, { analysis: undefined, status: "FAILED" });
    const llm3b = twoCallLlm(analystJson(false));
    await processChunk({ transcription, llm: llm3b, image, session, dirs, campaign: campaignWithoutPhoto, deleteAudioAfterProcessing: false }, c3);
    const u3b = llm3b.requests[0].user;
    assert.match(u3b, /Minutes since the last generated image: 20\./);
    assert.match(u3b, /Consecutive segments that ended with no new image: 1\./);
    assert.match(u3b, /- just haggling\n/);
    assert.doesNotMatch(u3b, /dry spell, new activity/);
  });
});

test("retrying a chunk after analysis failure does not re-run transcription", async () => {
  await withSession(async ({ session, dirs }) => {
    const chunk = session.createChunk(0, "/fake/chunk-001.wav");

    let transcribeCalls = 0;
    let analyzeCalls = 0;
    const transcription: TranscriptionProvider = {
      async transcribe() {
        transcribeCalls++;
        return { text: "Some transcript." };
      },
    };
    const llm: LLMProvider = {
      async complete() {
        analyzeCalls++;
        if (analyzeCalls === 1) throw new Error("llm timeout");
        return analystJson(false);
      },
    };
    const image: ImageProvider = { async generateImage() { throw new Error("should not be called"); } };

    const deps: ChunkProcessorDeps = { transcription, llm, image, session, dirs, campaign: campaignWithoutPhoto, deleteAudioAfterProcessing: false };
    await processChunk(deps, chunk);
    assert.equal(session.getChunk(chunk.id)!.status, "FAILED");

    // retry: pass the same (mutated) chunk record back in
    await processChunk(deps, session.getChunk(chunk.id)!);

    assert.equal(transcribeCalls, 1, "transcription should not be repeated on retry");
    assert.equal(analyzeCalls, 2);
    assert.equal(session.getChunk(chunk.id)!.status, "DONE");
  });
});

test("retrying an old chunk after newer chunks have already advanced the story does not rewind live scene/image state", async () => {
  await withSession(async ({ session, dirs }) => {
    // Chunk 0 completes normally and sets the live scene/image.
    const chunk0 = session.createChunk(0, "/fake/chunk-001.wav");
    const deps0: ChunkProcessorDeps = {
      transcription: { async transcribe() { return { text: "They enter a cave." }; } },
      llm: twoCallLlm(analystJson(true)),
      image: { async generateImage() { return { imageBuffer: Buffer.from("img0"), mimeType: "image/png" }; } },
      session, dirs, campaign: campaignWithoutPhoto, deleteAudioAfterProcessing: false,
    };
    await processChunk(deps0, chunk0);
    assert.equal(session.getChunk(chunk0.id)!.status, "DONE");
    const sceneAfter0 = session.snapshot().currentScene;
    const imageAfter0 = session.snapshot().currentImageUrl;
    assert.ok(sceneAfter0 && imageAfter0);

    // Chunk 1 fails transcription (simulating a transient failure) but chunk 2 completes and advances the story further.
    const chunk1 = session.createChunk(1, "/fake/chunk-002.wav");
    const failingDeps: ChunkProcessorDeps = {
      transcription: { async transcribe() { throw new Error("network blip"); } },
      llm: { async complete() { throw new Error("should not be called"); } },
      image: { async generateImage() { throw new Error("should not be called"); } },
      session, dirs, campaign: campaignWithoutPhoto, deleteAudioAfterProcessing: false,
    };
    await processChunk(failingDeps, chunk1);
    assert.equal(session.getChunk(chunk1.id)!.status, "FAILED");

    const chunk2 = session.createChunk(2, "/fake/chunk-003.wav");
    const deps2: ChunkProcessorDeps = {
      transcription: { async transcribe() { return { text: "They confront the dragon." }; } },
      llm: twoCallLlm(
        analystJson(true, { summary: "Later summary", current_scene: { location: "Dragon's lair", description: "A fiery lair.", characters_present: [], important_visual_elements: [] } }),
        writerJson({ shot: "A fiery dragon lair.", characters: [] }),
      ),
      image: { async generateImage() { return { imageBuffer: Buffer.from("img2"), mimeType: "image/png" }; } },
      session, dirs, campaign: campaignWithoutPhoto, deleteAudioAfterProcessing: false,
    };
    await processChunk(deps2, chunk2);
    assert.equal(session.getChunk(chunk2.id)!.status, "DONE");
    const sceneAfter2 = session.snapshot().currentScene;
    const imageAfter2 = session.snapshot().currentImageUrl;
    assert.notDeepEqual(sceneAfter2, sceneAfter0);
    assert.notEqual(imageAfter2, imageAfter0);

    // Now retry chunk1 (the old failure). It must record its own artifacts,
    // but must NOT rewind the live scene/image back to its own (older) result.
    const retryDeps: ChunkProcessorDeps = {
      transcription: { async transcribe() { return { text: "They enter a side passage." }; } },
      llm: twoCallLlm(analystJson(true)),
      image: { async generateImage() { return { imageBuffer: Buffer.from("img1-retry"), mimeType: "image/png" }; } },
      session, dirs, campaign: campaignWithoutPhoto, deleteAudioAfterProcessing: false,
    };
    await processChunk(retryDeps, session.getChunk(chunk1.id)!);

    assert.equal(session.getChunk(chunk1.id)!.status, "DONE", "the retried chunk itself should still complete and record its own artifacts");
    assert.deepEqual(session.snapshot().currentScene, sceneAfter2, "live scene must remain the newer chunk's scene, not be rewound by the old retry");
    assert.equal(session.snapshot().currentImageUrl, imageAfter2, "live image must remain the newer chunk's image, not be rewound by the old retry");
  });
});

test("persisted campaign metadata reaches analysis with the GM outside the character roster", async () => {
  const { CampaignManager } = await import("../campaign/campaign-manager.js");
  const { testPool } = await import("../testing/test-db.js");
  await withSession(async ({ session, dirs }) => {
    const pool = await testPool();
    const campaign = new CampaignManager(pool, path.join(dirs.root, "campaigns"));
    const created = await campaign.createCampaign("Lost Mines", "Morgan");
    await campaign.addCharacter(created.id, "Grimm", "dwarf warrior", "Alex");
    await campaign.addCharacter(created.id, "Elenwe", "elf wizard");
    let prompt = "";
    const chunk = session.createChunk(0, "/fake/chunk.wav");
    await processChunk({
      session, dirs, deleteAudioAfterProcessing: false,
      campaign: {
        getCampaign: () => campaign.getCampaign(created.id),
        getCampaignPhoto: () => campaign.getCampaignPhoto(created.id),
      },
      transcription: { async transcribe() { return { text: "Alex opens the door." }; } },
      llm: { async complete(req) { prompt = req.user; return analystJson(false); } },
      image: { async generateImage() { throw new Error("unexpected image"); } },
    }, chunk);
    assert.equal(session.getChunk(chunk.id)!.status, "DONE");
    assert.match(prompt, /Campaign: Lost Mines\nGame Master: Morgan/);
    const roster = prompt.split("Known characters:\n")[1].split("\n\n")[0];
    assert.equal(roster, "- Grimm (player: Alex): dwarf warrior\n- Elenwe: elf wizard");
    assert.doesNotMatch(roster, /Morgan/);
  });
});

// --- Billing gate (fix-billing-gate.md) --------------------------------------
//
// The gate resolves ownerId -> accounts.id via resolveAccountId(), which only
// maps SELF_HOST_OWNER_ID ("local") to account 1 (see identity.ts) — hosted
// per-account ownerIds aren't implemented yet. So these tests exercise the
// gate through the self-host account (id 1, shared across this file's other
// tests), each seeding a known balance via a fresh promo grant with its own
// idempotency key rather than assuming what balance earlier tests left behind.

async function selfHostBalanceMicros(pool: Awaited<ReturnType<typeof testPool>>): Promise<number> {
  const result = await pool.query<{ balance_micros_usd: string }>(
    "SELECT balance_micros_usd FROM account_balance WHERE account_id = 1",
  );
  return Number(result.rows[0]?.balance_micros_usd ?? 0);
}

test("billing gate: sufficient balance debits the real provider cost and completes the chunk normally", async () => {
  await withSession(async ({ session, dirs }) => {
    const pool = await testPool();
    const billing = new BillingLedger(pool);
    await billing.grantPromo({
      accountId: 1, amountMicrosUsd: 1_000_000, reason: "test: fund for sufficient-balance case",
      issuedByAccountId: 1, idempotencyKey: crypto.randomUUID(),
    });
    const balanceBefore = await selfHostBalanceMicros(pool);

    const chunk = session.createChunk(0, "/fake/chunk-001.wav");
    const transcription: TranscriptionProvider = { async transcribe() { return { text: "The party talks about strategy." }; } };
    const llm = twoCallLlm(analystJson(true), writerJson());
    const image: ImageProvider = { async generateImage() { return { imageBuffer: Buffer.from("x"), mimeType: "image/png", model: "img-model", costUsd: 0.03 }; } };
    const deps: ChunkProcessorDeps = {
      transcription, llm, image, session, dirs, campaign: campaignWithoutPhoto, deleteAudioAfterProcessing: false,
      spendGate: createEdition("hosted", billing).spendGate, getGenerationReserveUsd: () => 0.1,
    };
    await processChunk(deps, chunk);

    const final = session.getChunk(chunk.id)!;
    assert.equal(final.status, "DONE");
    assert.ok(final.imagePath, "image must actually be generated when the balance covers it");

    const balanceAfter = await selfHostBalanceMicros(pool);
    assert.ok(balanceAfter < balanceBefore, "a real generation must debit the balance");
  });
});

test("billing gate: insufficient balance skips the STT call, marks the chunk DONE in text-only mode, never calls the provider", async () => {
  await withSession(async ({ session, dirs }) => {
    const pool = await testPool();
    const billing = new BillingLedger(pool);
    // Drain the self-host account to exactly zero regardless of what earlier tests left behind.
    const currentBalance = await selfHostBalanceMicros(pool);
    if (currentBalance > 0) {
      await billing.debit(1, currentBalance, `test:drain:${crypto.randomUUID()}`);
    } else if (currentBalance < 0) {
      await billing.grantPromo({
        accountId: 1, amountMicrosUsd: -currentBalance, reason: "test: zero the balance",
        issuedByAccountId: 1, idempotencyKey: crypto.randomUUID(),
      });
    }
    assert.equal(await selfHostBalanceMicros(pool), 0);

    let transcribeCalled = false;
    const chunk = session.createChunk(0, "/fake/chunk-001.wav");
    const transcription: TranscriptionProvider = { async transcribe() { transcribeCalled = true; return { text: "should never run" }; } };
    const llm: LLMProvider = { async complete() { throw new Error("analyst must not run when STT was gated off"); } };
    const image: ImageProvider = { async generateImage() { throw new Error("image must not run"); } };
    const deps: ChunkProcessorDeps = {
      transcription, llm, image, session, dirs, campaign: campaignWithoutPhoto, deleteAudioAfterProcessing: false,
      spendGate: createEdition("hosted", billing).spendGate, getGenerationReserveUsd: () => 0.1,
    };
    await processChunk(deps, chunk);

    assert.equal(transcribeCalled, false, "the provider must never be called when the reserve can't be covered");
    const final = session.getChunk(chunk.id)!;
    assert.equal(final.status, "DONE", "the session continues in text mode rather than failing the chunk");
    assert.equal(final.skipReason, "skipped: insufficient balance");

    // Restore a healthy balance so later tests in this shared-account file aren't starved by this one.
    await billing.grantPromo({
      accountId: 1, amountMicrosUsd: 5_000_000, reason: "test: restore balance after drain",
      issuedByAccountId: 1, idempotencyKey: crypto.randomUUID(),
    });
  });
});

test("billing gate: a failed provider call still settles (releases) its reserve instead of leaking it", async () => {
  await withSession(async ({ session, dirs }) => {
    const pool = await testPool();
    const billing = new BillingLedger(pool);
    await billing.grantPromo({
      accountId: 1, amountMicrosUsd: 1_000_000, reason: "test: fund for failed-call case",
      issuedByAccountId: 1, idempotencyKey: crypto.randomUUID(),
    });
    const balanceBefore = await selfHostBalanceMicros(pool);

    const chunk = session.createChunk(0, "/fake/chunk-001.wav");
    const transcription: TranscriptionProvider = { async transcribe() { throw new Error("provider outage"); } };
    const llm: LLMProvider = { async complete() { throw new Error("must not be reached"); } };
    const image: ImageProvider = { async generateImage() { throw new Error("must not be reached"); } };
    const deps: ChunkProcessorDeps = {
      transcription, llm, image, session, dirs, campaign: campaignWithoutPhoto, deleteAudioAfterProcessing: false,
      spendGate: createEdition("hosted", billing).spendGate, getGenerationReserveUsd: () => 0.1,
    };
    await processChunk(deps, chunk);

    assert.equal(session.getChunk(chunk.id)!.status, "FAILED");
    const balanceAfter = await selfHostBalanceMicros(pool);
    assert.equal(balanceAfter, balanceBefore, "a released reserve (call never billed) must not leave the balance permanently down");
  });
});

/**
 * F4 (code review ADR §3.1): the reserve ref must be keyed by
 * jobId:stage on the pgboss path so a crash between reserve() and settle(),
 * followed by pg-boss redelivering the *same job*, reuses the same ref
 * instead of opening a second reserve that nothing will ever release —
 * permanently stuck debt on the account's balance.
 */
test("billing gate (F4): redelivering the same pg-boss job id reuses the prior reserve instead of opening a second one", async () => {
  await withSession(async ({ session, dirs }) => {
    const pool = await testPool();
    const billing = new BillingLedger(pool);
    await billing.grantPromo({
      accountId: 1, amountMicrosUsd: 1_000_000, reason: "test: fund for F4 redelivery case",
      issuedByAccountId: 1, idempotencyKey: crypto.randomUUID(),
    });

    const jobId = crypto.randomUUID();
    const transcription: TranscriptionProvider = { async transcribe() { return { text: "The party talks about strategy." }; } };
    const llm = twoCallLlm(analystJson(false));
    const image: ImageProvider = { async generateImage() { throw new Error("should not be called"); } };
    const deps: ChunkProcessorDeps = {
      transcription, llm, image, session, dirs, campaign: campaignWithoutPhoto, deleteAudioAfterProcessing: false,
      spendGate: createEdition("hosted", billing).spendGate, getGenerationReserveUsd: () => 0.1, jobId,
    };

    const chunk = session.createChunk(0, "/fake/chunk-001.wav");
    await processChunk(deps, session.getChunk(chunk.id)!);
    assert.equal(session.getChunk(chunk.id)!.status, "DONE");

    // Simulate pg-boss redelivering the exact same job (same jobId) against
    // a second chunk — the crash scenario this guards is "reserve, then the
    // process dies before settle"; what matters for F4 is that the STT
    // stage's reserve ref is identical across attempts sharing a jobId.
    const chunk2 = session.createChunk(1, "/fake/chunk-002.wav");
    await processChunk(deps, session.getChunk(chunk2.id)!);
    assert.equal(session.getChunk(chunk2.id)!.status, "DONE");

    const sttRef = `${jobId}:stt`;
    const sttReserveRows = await pool.query("SELECT 1 FROM billing_transactions WHERE external_ref = $1 AND reason = 'generation_reserve'", [sttRef]);
    assert.equal(sttReserveRows.rowCount, 1, "exactly one reserve row must exist for the shared jobId's stt stage, not one per processChunk call");
  });
});

test("billing gate: two concurrent reserves against a balance that covers only one — exactly one succeeds, balance never goes negative", async () => {
  const pool = await testPool();
  const billing = new BillingLedger(pool);
  const account = await pool.query<{ id: string }>(
    "INSERT INTO accounts (email) VALUES ($1) RETURNING id",
    [`billing-gate-race-${crypto.randomUUID()}@example.test`],
  );
  const accountId = Number(account.rows[0].id);
  const reserveMicros = 100_000; // 0.10 USD
  await billing.grantPromo({
    accountId, amountMicrosUsd: reserveMicros, reason: "test: exactly one reserve's worth",
    issuedByAccountId: 1, idempotencyKey: crypto.randomUUID(),
  });

  const results = await Promise.allSettled([
    billing.reserve(accountId, reserveMicros, `test:race:${crypto.randomUUID()}`),
    billing.reserve(accountId, reserveMicros, `test:race:${crypto.randomUUID()}`),
  ]);
  const fulfilled = results.filter((r) => r.status === "fulfilled");
  const rejected = results.filter((r) => r.status === "rejected");
  assert.equal(fulfilled.length, 1, "exactly one of the two concurrent reserves must succeed");
  assert.equal(rejected.length, 1, "the other must be rejected as insufficient balance, not silently succeed");
  assert.ok((rejected[0] as PromiseRejectedResult).reason instanceof InsufficientBalanceError);

  const balance = await pool.query<{ balance_micros_usd: string }>(
    "SELECT balance_micros_usd FROM account_balance WHERE account_id = $1",
    [accountId],
  );
  assert.ok(Number(balance.rows[0].balance_micros_usd) >= 0, "balance must never go negative from a race between two reserves");
});

test("billing gate: unconfigured billing (no ledger wired) never gates the pipeline — back-compat for tests and undeployed billing", async () => {
  await withSession(async ({ session, dirs }) => {
    const chunk = session.createChunk(0, "/fake/chunk-001.wav");
    const llm = twoCallLlm(analystJson(true), writerJson());
    const deps: ChunkProcessorDeps = {
      transcription: { async transcribe() { return { text: "The party talks about strategy." }; } },
      llm,
      image: { async generateImage() { return { imageBuffer: Buffer.from("x"), mimeType: "image/png" }; } },
      session, dirs, campaign: campaignWithoutPhoto, deleteAudioAfterProcessing: false,
      // billing / getGenerationReserveUsd both left unset.
    };
    await processChunk(deps, chunk);
    const final = session.getChunk(chunk.id)!;
    assert.equal(final.status, "DONE");
    assert.ok(final.imagePath);
  });
});

test("billing gate: self-host edition's spend gate always allows, even at a $0 billing balance — self-host has no dollar balance to enforce (regression for a live-site bug)", async () => {
  await withSession(async ({ session, dirs }) => {
    const pool = await testPool();
    const billing = new BillingLedger(pool);
    // Drain the self-host account to exactly zero — matches the live-site
    // report: PAID_CALLS_ENABLED=true, account_balance = $0.
    const currentBalance = await selfHostBalanceMicros(pool);
    if (currentBalance > 0) {
      await billing.debit(1, currentBalance, `test:drain-self-host:${crypto.randomUUID()}`);
    } else if (currentBalance < 0) {
      await billing.grantPromo({
        accountId: 1, amountMicrosUsd: -currentBalance, reason: "test: zero the balance",
        issuedByAccountId: 1, idempotencyKey: crypto.randomUUID(),
      });
    }
    assert.equal(await selfHostBalanceMicros(pool), 0);

    const chunk = session.createChunk(0, "/fake/chunk-001.wav");
    const transcription: TranscriptionProvider = { async transcribe() { return { text: "The party talks about strategy." }; } };
    const llm = twoCallLlm(analystJson(true), writerJson());
    const image: ImageProvider = { async generateImage() { return { imageBuffer: Buffer.from("x"), mimeType: "image/png", model: "img-model", costUsd: 0.03 }; } };
    const deps: ChunkProcessorDeps = {
      transcription, llm, image, session, dirs, campaign: campaignWithoutPhoto, deleteAudioAfterProcessing: false,
      spendGate: createEdition("self-host", billing).spendGate, getGenerationReserveUsd: () => 0.1,
    };
    await processChunk(deps, chunk);

    const final = session.getChunk(chunk.id)!;
    assert.equal(final.status, "DONE");
    assert.ok(final.imagePath, "self-host must run the full pipeline regardless of the (unused) billing balance");
    assert.equal(final.skipReason, undefined);
    assert.equal(await selfHostBalanceMicros(pool), 0, "self-host's spend gate must never touch the billing ledger");
  });
});
