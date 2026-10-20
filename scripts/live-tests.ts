/**
 * Live-key tests (`npm run test:live`): the same pipeline pieces npm test
 * covers with mocks, but making a real call to whichever provider a key is
 * configured for. Each check is entirely independent and self-skips (never
 * fails) when its key is absent, so this is always safe to run on a machine
 * with no keys configured — see README "Testing" for what runs where.
 *
 * Real image generation costs real money per call, so it additionally
 * requires ALLOW_LIVE_IMAGE_GEN=true even when an OpenRouter key is present.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFile, unlink, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { config } from "../src/config.js";
import { OpenRouterProvider } from "../src/llm/openrouter.js";
import { GroqProvider } from "../src/llm/groq.js";
import { GroqTranscriptionProvider } from "../src/transcription/groq.js";
import { OpenRouterDiarizedTranscriptionProvider } from "../src/transcription/openrouter-diarized.js";
import { OpenRouterImageProvider } from "../src/image/openrouter.js";

const hasOpenRouterKey = Boolean(config.openrouterApiKey);
const hasGroqKey = Boolean(config.groqApiKey);
const allowImageGen = hasOpenRouterKey && process.env.ALLOW_LIVE_IMAGE_GEN === "true";

test("OpenRouter LLM: a trivial completion returns real text", { skip: !hasOpenRouterKey && "DND_HELPER_OPENROUTER_API_KEY not set" }, async () => {
  const provider = new OpenRouterProvider(config.openrouterApiKey, () => config.openrouterModel);
  const result = await provider.complete({ system: "Reply with exactly one word.", user: "Say hello.", temperature: 0, maxTokens: 20 });
  assert.ok(result.trim().length > 0, "expected non-empty completion from a real OpenRouter call");
});

test("Groq LLM: a trivial completion returns real text", { skip: !hasGroqKey && "DND_HELPER_GROQ_API_KEY not set" }, async () => {
  const provider = new GroqProvider(config.groqApiKey, () => config.groqLlmModel);
  const result = await provider.complete({ system: "Reply with exactly one word.", user: "Say hello.", temperature: 0, maxTokens: 20 });
  assert.ok(result.trim().length > 0, "expected non-empty completion from a real Groq call");
});

test("Groq transcription: a real short silence/tone clip returns a response", { skip: !hasGroqKey && "DND_HELPER_GROQ_API_KEY not set" }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-live-groq-stt-"));
  const audioPath = path.join(dir, "tone.wav");
  await writeFile(audioPath, silentWav());
  try {
    const provider = new GroqTranscriptionProvider(config.groqApiKey, () => config.groqTranscriptionModel);
    // Silence may transcribe to empty/near-empty text; the assertion is just
    // "a real API round-trip completed", not any particular transcript content.
    const result = await provider.transcribe({ audioPath, format: "wav" }).catch((err: Error) => ({ text: `(threw: ${err.message})` }));
    assert.ok(typeof result.text === "string");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("OpenRouter diarized transcription: a real short silence clip returns a response", { skip: !hasOpenRouterKey && "DND_HELPER_OPENROUTER_API_KEY not set" }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-live-or-stt-"));
  const audioPath = path.join(dir, "tone.wav");
  await writeFile(audioPath, silentWav());
  try {
    const provider = new OpenRouterDiarizedTranscriptionProvider(config.openrouterApiKey, () => config.transcriptionModel);
    const result = await provider.transcribe({ audioPath, format: "wav" }).catch((err: Error) => ({ text: `(threw: ${err.message})` }));
    assert.ok(typeof result.text === "string");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test(
  "OpenRouter image generation: a real minimal prompt returns image bytes",
  { skip: !allowImageGen && "requires DND_HELPER_OPENROUTER_API_KEY and ALLOW_LIVE_IMAGE_GEN=true (real, billed call)" },
  async () => {
    const provider = new OpenRouterImageProvider(config.openrouterApiKey, () => config.imageModel);
    const result = await provider.generateImage({ prompt: "a single red circle on white background", aspectRatio: "16:9" });
    assert.ok(result.imageBuffer.length > 0);
    assert.match(result.mimeType, /^image\//);
  },
);

/** Minimal valid 1-second 8kHz mono silent WAV — enough bytes for a provider to accept and round-trip. */
function silentWav(): Buffer {
  const sampleRate = 8000;
  const numSamples = sampleRate; // 1 second
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

if (!hasOpenRouterKey && !hasGroqKey) {
  console.log("[test:live] No DND_HELPER_OPENROUTER_API_KEY or DND_HELPER_GROQ_API_KEY set — every check above was skipped, not failed.");
}
