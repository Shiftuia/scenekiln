import { test, after } from "node:test";
import assert from "node:assert/strict";
import { writeFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { GroqTranscriptionProvider } from "./groq.js";
import { config } from "../config.js";

// Exercises the real client wrapper (mocking only fetch) — flip the kill
// switch on for this suite so it still probes the real plumbing rather than
// the guard itself (see paid-calls-guard.test.ts). Restored in `after` so
// this doesn't leak into unrelated test files sharing this process.
const originalPaidCallsEnabled = config.paidCallsEnabled;
config.paidCallsEnabled = true;
after(() => { config.paidCallsEnabled = originalPaidCallsEnabled; });

test("GroqTranscriptionProvider.transcribe posts multipart form and parses text", async () => {
  const originalFetch = globalThis.fetch;
  let capturedForm: FormData | undefined;
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    capturedForm = init!.body as FormData;
    return {
      ok: true,
      status: 200,
      json: async () => ({ text: "  hello there  " }),
    } as unknown as Response;
  }) as unknown as typeof fetch;

  const audioPath = path.join(tmpdir(), `groq-test-${Date.now()}.wav`);
  await writeFile(audioPath, Buffer.from([0, 1, 2, 3]));

  try {
    const provider = new GroqTranscriptionProvider("test-key", () => "whisper-large-v3-turbo");
    const result = await provider.transcribe({ audioPath, format: "wav", language: "he" });
    assert.equal(result.text, "hello there");
    assert.ok(capturedForm instanceof FormData);
    assert.equal(capturedForm!.get("model"), "whisper-large-v3-turbo");
    assert.equal(capturedForm!.get("language"), "he");
  } finally {
    globalThis.fetch = originalFetch;
    await unlink(audioPath).catch(() => undefined);
  }
});

test("GroqTranscriptionProvider.transcribe throws when DND_HELPER_GROQ_API_KEY is empty", async () => {
  const audioPath = path.join(tmpdir(), `groq-test-empty-${Date.now()}.wav`);
  await writeFile(audioPath, Buffer.from([0]));
  try {
    const provider = new GroqTranscriptionProvider("", () => "whisper-large-v3-turbo");
    await assert.rejects(() => provider.transcribe({ audioPath, format: "wav" }), /DND_HELPER_GROQ_API_KEY is not set/);
  } finally {
    await unlink(audioPath).catch(() => undefined);
  }
});
