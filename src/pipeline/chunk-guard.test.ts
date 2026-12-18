import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { evaluateAudioChunk, isTranscriptSilent, probeAudioDuration, SILENT_BYTES_PER_SECOND, SKIP_REASON } from "./chunk-guard.js";

async function withTempFile(bytes: number, fn: (file: string) => Promise<void>) {
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-guard-"));
  const file = path.join(dir, "chunk.webm");
  await writeFile(file, Buffer.alloc(bytes, 1));
  try {
    await fn(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("evaluateAudioChunk skips a chunk shorter than minChunkSeconds (default 8)", async () => {
  await withTempFile(100_000, async (file) => {
    const v = await evaluateAudioChunk(file, { probe: async () => 5 });
    assert.equal(v.skip, true);
    if (v.skip) {
      assert.equal(v.reason, SKIP_REASON);
      assert.match(v.detail, /5\.0 s < 8 s/);
    }
  });
});

test("evaluateAudioChunk honours a custom minChunkSeconds", async () => {
  await withTempFile(100_000, async (file) => {
    assert.equal((await evaluateAudioChunk(file, { minChunkSeconds: 3, probe: async () => 5 })).skip, false);
    assert.equal((await evaluateAudioChunk(file, { minChunkSeconds: 30, probe: async () => 20 })).skip, true);
  });
});

test("evaluateAudioChunk skips digital silence by byte rate even when long enough", async () => {
  // 30 s of opus-encoded anullsrc is ~14 kB (~470 B/s) — far below speech (~16 kB/s).
  await withTempFile(14_213, async (file) => {
    const v = await evaluateAudioChunk(file, { probe: async () => 30 });
    assert.equal(v.skip, true);
    if (v.skip) assert.match(v.detail, /digital silence/);
  });
});

test("evaluateAudioChunk passes a real-sized speech chunk", async () => {
  // chunk-001 of the 2026-09-08 session: 214 748 bytes over 13.26 s.
  await withTempFile(214_748, async (file) => {
    const v = await evaluateAudioChunk(file, { probe: async () => 13.26 });
    assert.equal(v.skip, false);
    assert.equal(v.durationSeconds, 13.26);
  });
});

test("evaluateAudioChunk with an unknown duration only skips a tiny file", async () => {
  await withTempFile(SILENT_BYTES_PER_SECOND * 8 - 1, async (file) => {
    assert.equal((await evaluateAudioChunk(file, { probe: async () => undefined })).skip, true);
  });
  await withTempFile(SILENT_BYTES_PER_SECOND * 8, async (file) => {
    assert.equal((await evaluateAudioChunk(file, { probe: async () => undefined })).skip, false);
  });
});

test("evaluateAudioChunk skips a zero-byte file but lets a missing file through to the provider", async () => {
  await withTempFile(0, async (file) => {
    assert.equal((await evaluateAudioChunk(file, { probe: async () => 30 })).skip, true);
  });
  assert.equal((await evaluateAudioChunk("/nonexistent/dir/chunk.webm", { probe: async () => 30 })).skip, false);
});

test("probeAudioDuration returns undefined for an unreadable file instead of throwing", async () => {
  assert.equal(await probeAudioDuration("/nonexistent/dir/chunk.webm"), undefined);
});

test("isTranscriptSilent: empty / whitespace / under 15 chars is silent, real speech is not", () => {
  assert.equal(isTranscriptSilent(""), true);
  assert.equal(isTranscriptSilent("   \n  "), true);
  assert.equal(isTranscriptSilent("Uh-huh. Yes."), true);
  assert.equal(isTranscriptSilent("We walk through the forest, we walk through the forest"), false);
});

test("isTranscriptSilent judges diarized output on spoken text, not the speaker-label formatting", () => {
  const formatted = "[00:01] Speaker 0: Yes.\n[00:04] Speaker 1: Uh-huh.";
  assert.equal(formatted.length > 15, true);
  const segments = [
    { start: 1, end: 2, text: "Yes.", speaker: 0 },
    { start: 4, end: 5, text: "Uh-huh.", speaker: 1 },
  ];
  assert.equal(isTranscriptSilent(formatted, segments), true);
  assert.equal(
    isTranscriptSilent("[00:01] Speaker 0: Orcs are running at us from the forest.", [{ start: 1, end: 4, text: "Orcs are running at us from the forest.", speaker: 0 }]),
    false,
  );
  // Provider returned no segments (mai-transcribe-2 on silence) and no text.
  assert.equal(isTranscriptSilent("", undefined), true);
});
