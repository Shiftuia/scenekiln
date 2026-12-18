import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type pg from "pg";
import { SessionManager } from "../session/session-manager.js";
import { CampaignManager } from "../campaign/campaign-manager.js";
import { testPool } from "../testing/test-db.js";
import { DiskObjectStore } from "../storage/disk-object-store.js";
import { RecapStore } from "./recap-store.js";
import { RecapGenerationError } from "./recap-generator.js";
import type { NarrationScriptSource } from "./script-source.js";

const stubScriptSource: NarrationScriptSource = {
  async build(input) {
    const segments = input.chunks.filter((c) => c.imagePath).map((c) => ({ chunkId: c.chunkId, text: c.caption ?? "...", imagePath: c.imagePath }));
    return { script: segments.map((s) => s.text).join(" "), segments };
  },
};

async function withEligibleSession(fn: (ctx: { base: string; pool: pg.Pool; campaignId: string; sessionId: string }) => Promise<void>) {
  const base = await mkdtemp(path.join(tmpdir(), "dnd-recap-store-test-"));
  const pool = await testPool();
  const campaign = new CampaignManager(pool, base);
  const { id: campaignId } = await campaign.createCampaign("Test Campaign");
  const session = new SessionManager(pool, base, 10);
  const dirs = await session.startNew(campaignId, 10);
  const chunk = session.createChunk(0, path.join(dirs.audio, "chunk-001.webm"));
  session.updateChunk(chunk.id, { imagePath: path.join(dirs.images, "chunk-001.png"), recapCaption: "The hero entered the cave.", status: "DONE" });
  await session.flush();
  try {
    await fn({ base, pool, campaignId, sessionId: session.sessionId! });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

function slowSynthesizeStore(pool: pg.Pool, base: string, delayMs: number, synthCalls: { count: number }) {
  return new RecapStore(
    pool,
    base,
    {
      objectStore: new DiskObjectStore(base),
      tts: {
        async synthesize() {
          synthCalls.count++;
          await new Promise((r) => setTimeout(r, delayMs));
          return { audioBuffer: Buffer.from("fake-mp3"), mimeType: "audio/mpeg", model: "primary" };
        },
      },
      scriptSource: stubScriptSource,
      ttsVoice: "rex",
      maxScriptChars: 4000,
      languageDefault: "ru",
      probeAudioDuration: async () => 3,
    },
    { minImages: 1, captionCoverageMin: 0.5 },
  );
}

async function waitForReady(store: RecapStore, campaignId: string, sessionId: string, maxMs = 2000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < maxMs) {
    if ((await store.manifest(campaignId, sessionId))?.status === "READY") return;
    await new Promise((r) => setTimeout(r, 10));
  }
}

test("trigger dedups concurrent requests for the same session (only one synthesis call)", async () => {
  await withEligibleSession(async ({ base, pool, campaignId, sessionId }) => {
    const synthCalls = { count: 0 };
    const store = slowSynthesizeStore(pool, base, 30, synthCalls);
    await Promise.all([store.trigger(campaignId, sessionId), store.trigger(campaignId, sessionId), store.trigger(campaignId, sessionId)]);
    await waitForReady(store, campaignId, sessionId);
    assert.equal(synthCalls.count, 1, "three racing triggers must not fire three TTS calls");
    const manifest = await store.manifest(campaignId, sessionId);
    assert.equal(manifest?.status, "READY");
  });
});

test("trigger on an already-READY recap returns immediately without re-synthesizing", async () => {
  await withEligibleSession(async ({ base, pool, campaignId, sessionId }) => {
    const synthCalls = { count: 0 };
    const store = slowSynthesizeStore(pool, base, 5, synthCalls);
    await store.trigger(campaignId, sessionId);
    await waitForReady(store, campaignId, sessionId);
    assert.equal((await store.manifest(campaignId, sessionId))?.status, "READY");

    const result = await store.trigger(campaignId, sessionId);
    assert.equal(result.status, "READY");
    assert.equal(synthCalls.count, 1, "second trigger must be a cache hit");
  });
});

test("recoverInterrupted marks a recap left generating by a restart as FAILED and retriable", async () => {
  await withEligibleSession(async ({ base, pool, campaignId, sessionId }) => {
    const store = slowSynthesizeStore(pool, base, 5, { count: 0 });
    await pool.query(
      `UPDATE game_sessions SET recap = $1::jsonb WHERE campaign_id = $2 AND slug = $3`,
      [JSON.stringify({ status: "GENERATING_AUDIO", script: "The hero entered the cave." }), campaignId, sessionId],
    );

    assert.equal(await store.recoverInterrupted(), 1);
    const status = await store.status(campaignId, sessionId);
    assert.equal(status.status, "FAILED");
    assert.match(status.error ?? "", /interrupted/i);
  });
});

test("trigger on an ineligible session (no images) rejects without starting a job", async () => {
  const base = await mkdtemp(path.join(tmpdir(), "dnd-recap-store-test-"));
  try {
    const pool = await testPool();
    const campaign = new CampaignManager(pool, base);
    const { id: campaignId } = await campaign.createCampaign("Test Campaign");
    const session = new SessionManager(pool, base, 10);
    await session.startNew(campaignId, 10);
    await session.flush();
    const synthCalls = { count: 0 };
    const store = slowSynthesizeStore(pool, base, 5, synthCalls);
    await assert.rejects(
      () => store.trigger(campaignId, session.sessionId!),
      (err: unknown) => err instanceof RecapGenerationError && err.retriable === false,
    );
    assert.equal(synthCalls.count, 0);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("manifest maps slides to media URLs with caption/timing/per-slide audio from the persisted recap", async () => {
  await withEligibleSession(async ({ base, pool, campaignId, sessionId }) => {
    const synthCalls = { count: 0 };
    const store = slowSynthesizeStore(pool, base, 5, synthCalls);
    await store.trigger(campaignId, sessionId);
    await waitForReady(store, campaignId, sessionId);

    const manifest = await store.manifest(campaignId, sessionId);
    assert.equal(manifest?.status, "READY");
    assert.equal(manifest?.audioUrl, undefined, "per-segment recaps have no shared whole-recap audio file");
    assert.equal(manifest?.slides?.length, 1);
    assert.match(manifest!.slides![0].imageUrl, new RegExp(`/media/${campaignId}/sessions/${sessionId}/images/chunk-001\\.png$`));
    assert.match(manifest!.slides![0].audioUrl ?? "", new RegExp(`/media/${campaignId}/sessions/${sessionId}/recap/segments/.+\\.mp3$`));
    assert.equal(manifest!.slides![0].caption, "The hero entered the cave.");
    assert.equal(manifest!.slides![0].startMs, 0);
    assert.ok(manifest!.slides![0].durationMs > 0);
  });
});

test("status on a session that never requested a recap reports NOT_REQUESTED", async () => {
  await withEligibleSession(async ({ base, pool, campaignId, sessionId }) => {
    const store = slowSynthesizeStore(pool, base, 5, { count: 0 });
    const status = await store.status(campaignId, sessionId);
    assert.equal(status.status, "NOT_REQUESTED");
  });
});
