import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type pg from "pg";
import { SessionManager } from "../session/session-manager.js";
import { CampaignManager } from "../campaign/campaign-manager.js";
import { testPool } from "../testing/test-db.js";
import { DiskObjectStore } from "../storage/disk-object-store.js";
import { generateRecap, RecapGenerationError, type RecapGeneratorDeps } from "./recap-generator.js";
import type { NarrationScriptSource } from "./script-source.js";

async function withSessionWithImage(fn: (ctx: { session: SessionManager; pool: pg.Pool; base: string; campaignId: string }) => Promise<void>) {
  const base = await mkdtemp(path.join(tmpdir(), "dnd-recap-test-"));
  const pool = await testPool();
  const campaign = new CampaignManager(pool, base);
  const { id: campaignId } = await campaign.createCampaign("Test Campaign");
  const session = new SessionManager(pool, base, 10);
  const dirs = await session.startNew(campaignId, 10);
  const chunk = session.createChunk(0, path.join(dirs.audio, "chunk-001.webm"));
  session.updateChunk(chunk.id, { imagePath: path.join(dirs.images, "chunk-001.png"), recapCaption: "The hero entered the cave.", status: "DONE" });
  await session.flush();
  try {
    await fn({ session, pool, base, campaignId });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

const stubScriptSource: NarrationScriptSource = {
  async build(input) {
    const segments = input.chunks.filter((c) => c.imagePath).map((c) => ({ chunkId: c.chunkId, text: c.caption ?? "...", imagePath: c.imagePath }));
    return { script: segments.map((s) => s.text).join(" "), segments };
  },
};

function baseDeps(pool: pg.Pool, base: string, overrides: Partial<RecapGeneratorDeps> = {}): RecapGeneratorDeps {
  return {
    pool,
    campaignsDir: base,
    objectStore: new DiskObjectStore(base),
    tts: { async synthesize() { return { audioBuffer: Buffer.from("fake-mp3"), mimeType: "audio/mpeg", model: "primary", costUsd: 0.01 }; } },
    scriptSource: stubScriptSource,
    ttsVoice: "rex",
    maxScriptChars: 4000,
    languageDefault: "ru",
    probeAudioDuration: async () => 3, // 3s of audio
    ...overrides,
  };
}

test("generates a recap: one audio clip per segment, per-segment durations sum to the total, persists a READY record", async () => {
  await withSessionWithImage(async ({ pool, base, campaignId, session }) => {
    const record = await generateRecap(baseDeps(pool, base), campaignId, session.sessionId!);
    assert.equal(record.status, "READY");
    assert.equal(record.durationMs, 3000);
    assert.equal(record.segments?.length, 1);
    assert.equal(record.segments?.[0].durationMs, 3000);
    assert.ok(record.segments?.[0].audioKey?.endsWith(".mp3"));
    assert.equal(record.audioPath, undefined, "per-segment recaps have no shared whole-recap audio file");
    assert.equal(record.costUsd, 0.01);
    const audioBytes = await readFile(path.join(base, record.segments![0].audioKey!));
    assert.equal(audioBytes.toString(), "fake-mp3");

    const costRows = await pool.query<{ call_type: string; model: string; provider_cost_usd: string }>(
      "SELECT call_type, model, provider_cost_usd FROM generation_costs WHERE campaign_id = $1",
      [campaignId],
    );
    assert.equal(costRows.rows.length, 1, "one cost row per segment, same as every other provider call, so cost:report sees it");
    assert.equal(costRows.rows[0].call_type, "tts");
    assert.equal(costRows.rows[0].model, "primary");
    assert.equal(Number.parseFloat(costRows.rows[0].provider_cost_usd), 0.01);
  });
});

test("multiple segments: one TTS call per segment, each gets its own audioKey and cost row", async () => {
  await withSessionWithImage(async ({ pool, base, campaignId, session }) => {
    const dirs = { images: path.join(base) };
    const chunk2 = session.createChunk(1, path.join(base, "chunk-002.webm"));
    session.updateChunk(chunk2.id, { imagePath: path.join(dirs.images, "chunk-002.png"), recapCaption: "The battle began.", status: "DONE" });
    await session.flush();

    let synthCalls = 0;
    const deps = baseDeps(pool, base, {
      tts: { async synthesize() { synthCalls++; return { audioBuffer: Buffer.from(`clip-${synthCalls}`), mimeType: "audio/mpeg", model: "primary", costUsd: 0.01 }; } },
    });
    const record = await generateRecap(deps, campaignId, session.sessionId!);
    assert.equal(synthCalls, 2, "one TTS call per segment, not one for the whole script");
    assert.equal(record.segments?.length, 2);
    const keys = record.segments!.map((s) => s.audioKey);
    assert.equal(new Set(keys).size, 2, "each segment gets its own audio object");
    assert.equal(record.durationMs, 6000, "total duration is the sum of every segment's own duration");

    const costRows = await pool.query<{ id: string }>("SELECT id FROM generation_costs WHERE campaign_id = $1 AND call_type = 'tts'", [campaignId]);
    assert.equal(costRows.rows.length, 2, "per-segment cost recording — one row per image, not one per recap");
  });
});

test("cache hit: a second call returns the same record without calling the TTS provider again", async () => {
  await withSessionWithImage(async ({ pool, base, campaignId, session }) => {
    let synthCalls = 0;
    const deps = baseDeps(pool, base, {
      tts: {
        async synthesize() {
          synthCalls++;
          return { audioBuffer: Buffer.from("fake-mp3"), mimeType: "audio/mpeg", model: "primary" };
        },
      },
    });
    const first = await generateRecap(deps, campaignId, session.sessionId!);
    const second = await generateRecap(deps, campaignId, session.sessionId!);
    assert.equal(synthCalls, 1, "the cached recap must not re-synthesize");
    assert.equal(second.segments?.[0].audioKey, first.segments?.[0].audioKey);
    assert.equal(second.generatedAt, first.generatedAt);
  });
});

test("no images: throws a non-retriable RecapGenerationError and does not call TTS", async () => {
  const base = await mkdtemp(path.join(tmpdir(), "dnd-recap-test-"));
  try {
    const pool = await testPool();
    const campaign = new CampaignManager(pool, base);
    const { id: campaignId } = await campaign.createCampaign("Test Campaign");
    const session = new SessionManager(pool, base, 10);
    await session.startNew(campaignId, 10);
    await session.flush();

    let called = false;
    const deps = baseDeps(pool, base, { tts: { async synthesize() { called = true; return { audioBuffer: Buffer.from("x"), mimeType: "audio/mpeg", model: "p" }; } } });
    await assert.rejects(
      () => generateRecap(deps, campaignId, session.sessionId!),
      (err: unknown) => err instanceof RecapGenerationError && err.retriable === false,
    );
    assert.equal(called, false);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("one segment's TTS permanently fails: recap still completes READY with a silent slide for it, not a whole-recap failure", async () => {
  await withSessionWithImage(async ({ pool, base, campaignId, session }) => {
    const deps = baseDeps(pool, base, {
      tts: { async synthesize() { throw new Error("502 bad gateway"); } },
      secondsPerImage: 7,
      segmentRetryDelaysMs: [1, 1],
      segmentRetrySleep: async () => undefined,
    });
    const record = await generateRecap(deps, campaignId, session.sessionId!);
    assert.equal(record.status, "READY", "a single segment's permanent TTS failure must not fail the whole recap (card 2)");
    assert.equal(record.segments?.[0].audioKey, undefined);
    assert.equal(record.segments?.[0].durationMs, 7000);

    const costRows = await pool.query<{ succeeded: boolean }>("SELECT succeeded FROM generation_costs WHERE campaign_id = $1", [campaignId]);
    assert.equal(costRows.rows.length, 1);
    assert.equal(costRows.rows[0].succeeded, false);
  });
});

test("empty narration script is treated as a retriable failure (never silently produces a blank recap)", async () => {
  await withSessionWithImage(async ({ pool, base, campaignId, session }) => {
    const deps = baseDeps(pool, base, { scriptSource: { async build() { return { script: "  ", segments: [] }; } } });
    await assert.rejects(
      () => generateRecap(deps, campaignId, session.sessionId!),
      (err: unknown) => err instanceof RecapGenerationError && err.retriable === true,
    );
  });
});

test("ffprobe unavailable: falls back to the measured Russian chars/second estimate instead of throwing", async () => {
  await withSessionWithImage(async ({ pool, base, campaignId, session }) => {
    const deps = baseDeps(pool, base, { probeAudioDuration: async () => undefined });
    const record = await generateRecap(deps, campaignId, session.sessionId!);
    assert.equal(record.status, "READY");
    assert.ok(record.durationMs! > 0);
  });
});
