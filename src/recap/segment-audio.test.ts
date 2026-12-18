import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DiskObjectStore } from "../storage/disk-object-store.js";
import { synthesizeSegments, type SegmentSynthesisConfig } from "./segment-audio.js";
import type { RecapSegment } from "../types.js";

function baseConfig(base: string, overrides: Partial<SegmentSynthesisConfig> = {}): SegmentSynthesisConfig {
  return {
    tts: { async synthesize() { return { audioBuffer: Buffer.from("fake-mp3"), mimeType: "audio/mpeg", model: "primary", costUsd: 0.01 }; } },
    objectStore: new DiskObjectStore(base),
    campaignsDir: base,
    probeAudioDuration: async () => 3,
    voice: "rex",
    language: "ru",
    secondsPerImage: 7,
    campaignId: "camp",
    sessionId: "sess",
    sleep: async () => undefined, // never really wait in tests
    ...overrides,
  };
}

const seg = (chunkId: string, text = "The hero entered the cave."): Omit<RecapSegment, "startMs" | "durationMs"> => ({ chunkId, text, imagePath: `/x/${chunkId}.png` });

test("synthesizes one clip per segment, writes its own audioKey and ffprobe duration", async () => {
  const base = await mkdtemp(path.join(tmpdir(), "dnd-segment-audio-"));
  try {
    const results = await synthesizeSegments([seg("c1"), seg("c2")], baseConfig(base));
    assert.equal(results.length, 2);
    for (const r of results) {
      assert.equal(r.failed, false);
      assert.equal(r.durationMs, 3000);
      assert.ok(r.audioKey?.endsWith(`recap/segments/${r.chunkId}.mp3`));
      const bytes = await readFile(path.join(base, r.audioKey!));
      assert.equal(bytes.toString(), "fake-mp3");
      assert.equal(r.model, "primary");
      assert.equal(r.costUsd, 0.01);
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("caps concurrency to the configured limit", async () => {
  const base = await mkdtemp(path.join(tmpdir(), "dnd-segment-audio-"));
  try {
    let inFlight = 0;
    let maxInFlight = 0;
    const config = baseConfig(base, {
      concurrency: 3,
      tts: {
        async synthesize() {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((r) => setTimeout(r, 5));
          inFlight--;
          return { audioBuffer: Buffer.from("x"), mimeType: "audio/mpeg", model: "m" };
        },
      },
    });
    const segments = Array.from({ length: 8 }, (_, i) => seg(`c${i}`));
    await synthesizeSegments(segments, config);
    assert.ok(maxInFlight <= 3, `expected at most 3 concurrent calls, saw ${maxInFlight}`);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("an empty-text segment (silent bridge) gets no TTS call and a secondsPerImage-long silent slide", async () => {
  const base = await mkdtemp(path.join(tmpdir(), "dnd-segment-audio-"));
  try {
    let calls = 0;
    const config = baseConfig(base, { tts: { async synthesize() { calls++; return { audioBuffer: Buffer.from("x"), mimeType: "audio/mpeg", model: "m" }; } } });
    const results = await synthesizeSegments([seg("c1", "")], config);
    assert.equal(calls, 0);
    assert.equal(results[0].failed, false);
    assert.equal(results[0].audioKey, undefined);
    assert.equal(results[0].durationMs, 7000);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("retries only the failed segment (2 retries, others already succeeded are never re-synthesized)", async () => {
  const base = await mkdtemp(path.join(tmpdir(), "dnd-segment-audio-"));
  try {
    const callsPerChunk = new Map<string, number>();
    const sleeps: number[] = [];
    const config = baseConfig(base, {
      sleep: async (ms) => { sleeps.push(ms); },
      tts: {
        async synthesize(request) {
          // c1 always succeeds; c2 fails twice then succeeds on the 3rd attempt.
          const chunkText = request.text;
          const n = (callsPerChunk.get(chunkText) ?? 0) + 1;
          callsPerChunk.set(chunkText, n);
          if (chunkText === "flaky" && n < 3) throw new Error("502 bad gateway");
          return { audioBuffer: Buffer.from("x"), mimeType: "audio/mpeg", model: "m" };
        },
      },
    });
    const results = await synthesizeSegments([seg("c1", "stable"), seg("c2", "flaky")], config);
    assert.equal(callsPerChunk.get("stable"), 1, "the segment that succeeded first try is never retried");
    assert.equal(callsPerChunk.get("flaky"), 3);
    assert.deepEqual(sleeps, [5_000, 20_000]);
    assert.equal(results[0].failed, false);
    assert.equal(results[1].failed, false);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("all retries exhausted: falls back to a silent secondsPerImage slide instead of throwing", async () => {
  const base = await mkdtemp(path.join(tmpdir(), "dnd-segment-audio-"));
  try {
    const config = baseConfig(base, {
      secondsPerImage: 7,
      tts: { async synthesize() { throw new Error("permanently down"); } },
    });
    const results = await synthesizeSegments([seg("c1")], config);
    assert.equal(results[0].failed, true);
    assert.equal(results[0].audioKey, undefined);
    assert.equal(results[0].durationMs, 7000);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("ffprobe unavailable: falls back to the measured chars/second estimate for that segment", async () => {
  const base = await mkdtemp(path.join(tmpdir(), "dnd-segment-audio-"));
  try {
    const config = baseConfig(base, { probeAudioDuration: async () => undefined });
    const results = await synthesizeSegments([seg("c1", "a".repeat(149))], config);
    assert.equal(results[0].failed, false);
    assert.equal(results[0].durationMs, 10_000); // 149 chars / 14.9 chars/s (ru)
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
