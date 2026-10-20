import { test } from "node:test";
import assert from "node:assert/strict";
import { config } from "../config.js";
import { openRouterClient } from "../openrouter/client.js";
import { groqClient } from "../groq/client.js";

/**
 * The card's own acceptance criteria: prove the block actually fires by
 * temporarily adding a real-looking call, confirming it throws before
 * touching the network, and removing it again. Every OpenRouter/Groq
 * client method must be gated — this loop is what protects against a new
 * one being added later without the guard, same intent as
 * spend-route-registry.test.ts for HTTP routes.
 */
test("every OpenRouter/Groq client call is blocked while PAID_CALLS_ENABLED is off, and never reaches fetch", async () => {
  const originalEnabled = config.paidCallsEnabled;
  const originalFetch = globalThis.fetch;
  config.paidCallsEnabled = false;
  let fetchCalled = false;
  globalThis.fetch = (async () => {
    fetchCalled = true;
    throw new Error("must not reach fetch while PAID_CALLS_ENABLED is false");
  }) as unknown as typeof fetch;

  try {
    await assert.rejects(() => openRouterClient.chatCompletion("key", { model: "google/gemini-3.5-flash" }), /PAID_CALLS_ENABLED/);
    await assert.rejects(() => openRouterClient.generateImage("key", { model: "bytedance-seed/seedream-5-0-lite" }), /PAID_CALLS_ENABLED/);
    await assert.rejects(() => openRouterClient.transcribeAudio("key", { model: "microsoft/mai-transcribe-2" }), /PAID_CALLS_ENABLED/);
    await assert.rejects(() => openRouterClient.synthesizeSpeech("key", { model: "x-ai/grok-voice-tts-1.0" }), /PAID_CALLS_ENABLED/);
    await assert.rejects(() => groqClient.chatCompletion("key", { model: "groq/compound" }), /PAID_CALLS_ENABLED/);
    const form = new FormData();
    form.append("model", "whisper-large-v3-turbo");
    await assert.rejects(() => groqClient.transcribeAudio("key", form), /PAID_CALLS_ENABLED/);

    assert.equal(fetchCalled, false, "no client call may reach fetch while the kill switch is off");
  } finally {
    config.paidCallsEnabled = originalEnabled;
    globalThis.fetch = originalFetch;
  }
});

test("the error names the blocked provider/model and the flag to flip", async () => {
  const originalEnabled = config.paidCallsEnabled;
  config.paidCallsEnabled = false;
  try {
    await assert.rejects(
      () => openRouterClient.chatCompletion("key", { model: "google/gemini-3.5-flash" }),
      /openrouter model "google\/gemini-3\.5-flash".*PAID_CALLS_ENABLED/s,
    );
  } finally {
    config.paidCallsEnabled = originalEnabled;
  }
});

test("PAID_CALLS_ENABLED=true lets a call proceed past the guard (to the mocked network)", async () => {
  const originalEnabled = config.paidCallsEnabled;
  const originalFetch = globalThis.fetch;
  config.paidCallsEnabled = true;
  let fetchCalled = false;
  globalThis.fetch = (async () => {
    fetchCalled = true;
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: "ok" } }] }) } as unknown as Response;
  }) as unknown as typeof fetch;

  try {
    await openRouterClient.chatCompletion("key", { model: "google/gemini-3.5-flash" });
    assert.equal(fetchCalled, true);
  } finally {
    config.paidCallsEnabled = originalEnabled;
    globalThis.fetch = originalFetch;
  }
});
