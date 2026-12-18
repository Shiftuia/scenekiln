import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { OpenRouterDiarizedTranscriptionProvider } from "./openrouter-diarized.js";
import { distinctSpeakers, formatDiarizedTranscript } from "./format.js";

function fakeClient(response: unknown) {
  const calls: { apiKey: string; body: Record<string, unknown> }[] = [];
  return {
    calls,
    client: {
      async transcribeAudio(apiKey: string, body: unknown) {
        calls.push({ apiKey, body: body as Record<string, unknown> });
        return response;
      },
    },
  };
}

const DIARIZED_RESPONSE = {
  text: "We walk through the forest. Sela turns into a cat.",
  language: "en",
  duration: 39.8,
  segments: [
    { id: 0, start: 2.0, end: 25.2, text: " We walk through the forest.", speaker: 0 },
    { id: 1, start: 25.4, end: 25.7, text: "Sela", speaker: 1 },
    { id: 2, start: 27.1, end: 37.5, text: "turns into a cat.", speaker: 1 },
  ],
  usage: { seconds: 40, cost: 0.0011 },
};

async function withAudioFile(ext: string, fn: (audioPath: string) => Promise<void>) {
  const audioPath = path.join(tmpdir(), `diarized-test-${Date.now()}-${Math.random().toString(36).slice(2)}.${ext}`);
  await writeFile(audioPath, Buffer.from([1, 2, 3, 4]));
  try {
    await fn(audioPath);
  } finally {
    await unlink(audioPath).catch(() => undefined);
  }
}

test("diarized provider sends mai-transcribe-2 body with azure diarization enabled and returns speaker-labeled turns", async () => {
  const { client, calls } = fakeClient(DIARIZED_RESPONSE);
  await withAudioFile("wav", async (audioPath) => {
    const provider = new OpenRouterDiarizedTranscriptionProvider("key", () => "microsoft/mai-transcribe-2", {
      client,
      transcode: async () => { throw new Error("wav must not be transcoded"); },
    });
    const result = await provider.transcribe({ audioPath, format: "wav", language: "en" });

    assert.equal(calls.length, 1);
    const body = calls[0].body;
    assert.equal(body.model, "microsoft/mai-transcribe-2");
    assert.equal(body.response_format, "verbose_json");
    assert.equal(body.language, "en");
    assert.deepEqual(body.provider, { options: { azure: { diarization: { enabled: true } } } });
    assert.deepEqual(body.input_audio, { data: Buffer.from([1, 2, 3, 4]).toString("base64"), format: "wav" });

    assert.equal(
      result.text,
      "[00:02] Speaker 0: We walk through the forest.\n[00:25] Speaker 1: Sela turns into a cat.",
    );
    assert.equal(result.segments?.length, 3);
    assert.equal(result.segments?.[0].speaker, 0);
    assert.equal(result.segments?.[0].text, "We walk through the forest.");
  });
});

test("diarized provider transcodes browser webm to mp3 before upload", async () => {
  const { client, calls } = fakeClient(DIARIZED_RESPONSE);
  await withAudioFile("webm", async (audioPath) => {
    let transcoded: string | undefined;
    const provider = new OpenRouterDiarizedTranscriptionProvider("key", () => "microsoft/mai-transcribe-2", {
      client,
      transcode: async (p) => { transcoded = p; return Buffer.from("MP3!"); },
    });
    await provider.transcribe({ audioPath, format: "webm" });
    assert.equal(transcoded, audioPath);
    assert.deepEqual(calls[0].body.input_audio, { data: Buffer.from("MP3!").toString("base64"), format: "mp3" });
  });
});

test("diarized provider falls back to plain text when the response has no speaker data", async () => {
  const { client } = fakeClient({ text: "  plain text  ", segments: [{ start: 0, end: 1, text: "plain text" }] });
  await withAudioFile("mp3", async (audioPath) => {
    const provider = new OpenRouterDiarizedTranscriptionProvider("key", () => "m", { client, transcode: async () => Buffer.alloc(0) });
    const result = await provider.transcribe({ audioPath, format: "mp3" });
    assert.equal(result.text, "plain text");
  });
});

test("diarized provider throws on empty transcription", async () => {
  const { client } = fakeClient({ text: "", segments: [] });
  await withAudioFile("mp3", async (audioPath) => {
    const provider = new OpenRouterDiarizedTranscriptionProvider("key", () => "m", { client, transcode: async () => Buffer.alloc(0) });
    await assert.rejects(() => provider.transcribe({ audioPath, format: "mp3" }), /empty text/);
  });
});

test("formatDiarizedTranscript merges consecutive same-speaker segments and skips empties", () => {
  const text = formatDiarizedTranscript([
    { start: 0, end: 1, text: "Hello", speaker: 0 },
    { start: 1, end: 2, text: "   ", speaker: 0 },
    { start: 2, end: 3, text: "there.", speaker: 0 },
    { start: 65, end: 66, text: "Hi.", speaker: 1 },
    { start: 70, end: 71, text: "Back.", speaker: 0 },
  ]);
  assert.equal(text, "[00:00] Speaker 0: Hello there.\n[01:05] Speaker 1: Hi.\n[01:10] Speaker 0: Back.");
  assert.equal(formatDiarizedTranscript([{ start: 0, end: 1, text: "no speakers" }]), undefined);
  assert.equal(formatDiarizedTranscript(undefined), undefined);
});

test("distinctSpeakers lists indices in first-appearance order", () => {
  assert.deepEqual(
    distinctSpeakers([
      { start: 0, end: 1, text: "a", speaker: 2 },
      { start: 1, end: 2, text: "b", speaker: 0 },
      { start: 2, end: 3, text: "c", speaker: 2 },
      { start: 3, end: 4, text: "d" },
    ]),
    [2, 0],
  );
});
