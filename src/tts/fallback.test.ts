import { test } from "node:test";
import assert from "node:assert/strict";
import { FallbackTtsProvider } from "./fallback.js";
import type { SynthesizeSpeechRequest, SynthesizeSpeechResult, TtsProvider } from "./provider.js";

function fakeProvider(behavior: (() => SynthesizeSpeechResult) | (() => never)[], _model: string): TtsProvider & { calls: SynthesizeSpeechRequest[] } {
  const behaviors = Array.isArray(behavior) ? behavior : [behavior];
  const calls: SynthesizeSpeechRequest[] = [];
  let i = 0;
  return {
    calls,
    async synthesize(request) {
      calls.push(request);
      const fn = behaviors[Math.min(i, behaviors.length - 1)];
      i++;
      return fn();
    },
  };
}

function okResult(model: string): SynthesizeSpeechResult {
  return { audioBuffer: Buffer.from("audio"), mimeType: "audio/mpeg", model, costUsd: 0.01 };
}

test("primary success: fallback is never called", async () => {
  const primary = fakeProvider(() => okResult("primary"), "primary");
  const fallback = fakeProvider(() => { throw new Error("must not be called"); }, "fallback");
  const provider = new FallbackTtsProvider(primary, fallback, "fallback-voice");

  const result = await provider.synthesize({ text: "hi", voice: "rex" });
  assert.equal(result.model, "primary");
  assert.equal(primary.calls.length, 1);
  assert.equal(fallback.calls.length, 0);
});

test("primary failure falls through to the fallback provider once without multiplying retries (OR-04)", async () => {
  const primary = fakeProvider(() => { throw new Error("502 bad gateway"); }, "primary");
  const fallback = fakeProvider(() => okResult("fallback"), "fallback");
  const provider = new FallbackTtsProvider(primary, fallback, "fallback-voice-id");

  const result = await provider.synthesize({ text: "hi", voice: "rex" });
  assert.equal(result.model, "fallback");
  assert.equal(primary.calls.length, 1, "primary is called once before falling through (no inner retry)");
  assert.equal(fallback.calls.length, 1);
  assert.equal(fallback.calls[0].voice, "fallback-voice-id", "fallback uses its own configured voice, not the primary's");
});

test("both providers fail: throws a combined error surfacing both messages", async () => {
  const primary = fakeProvider(() => { throw new Error("primary down"); }, "primary");
  const fallback = fakeProvider(() => { throw new Error("fallback down"); }, "fallback");
  const provider = new FallbackTtsProvider(primary, fallback, "fallback-voice");

  await assert.rejects(() => provider.synthesize({ text: "hi", voice: "rex" }), /primary down.*fallback down/s);
});
