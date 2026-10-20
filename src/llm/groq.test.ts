import { test, after } from "node:test";
import assert from "node:assert/strict";
import { GroqProvider } from "./groq.js";
import { config } from "../config.js";

// These tests exercise the real client wrapper (mocking only fetch), which
// now sits behind the PAID_CALLS_ENABLED kill switch — flip it on for the
// duration of this suite so the tests still probe the real request/response
// plumbing rather than the guard itself (see paid-calls-guard.test.ts).
// Restored in `after` so this doesn't leak into unrelated test files that
// happen to run later in the same `node --test` process.
const originalPaidCallsEnabled = config.paidCallsEnabled;
config.paidCallsEnabled = true;
after(() => { config.paidCallsEnabled = originalPaidCallsEnabled; });

function fakeFetchReturning(body: unknown, ok = true, status = 200): typeof fetch {
  return (async () =>
    ({
      ok,
      status,
      statusText: "",
      json: async () => body,
      text: async () => JSON.stringify(body),
    }) as unknown as Response) as unknown as typeof fetch;
}

test("GroqProvider.complete sends OpenAI-compatible chat body and parses content", async () => {
  const originalFetch = globalThis.fetch;
  let capturedBody: any;
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    capturedBody = JSON.parse(init!.body as string);
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: '{"ok":true}' } }] }),
    } as unknown as Response;
  }) as unknown as typeof fetch;

  try {
    const provider = new GroqProvider("test-key", () => "groq/compound");
    const result = await provider.complete({ system: "sys", user: "usr", jsonMode: true });
    assert.equal(result, '{"ok":true}');
    assert.equal(capturedBody.model, "groq/compound");
    assert.deepEqual(capturedBody.response_format, { type: "json_object" });
    assert.equal(capturedBody.messages[0].content, "sys");
    assert.equal(capturedBody.messages[1].content, "usr");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("GroqProvider.complete throws when DND_HELPER_GROQ_API_KEY is empty", async () => {
  const provider = new GroqProvider("", () => "groq/compound");
  await assert.rejects(() => provider.complete({ system: "s", user: "u" }), /DND_HELPER_GROQ_API_KEY is not set/);
});

test("GroqProvider.complete throws on missing message content", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fakeFetchReturning({ choices: [{ message: {} }] });
  try {
    const provider = new GroqProvider("test-key", () => "groq/compound");
    await assert.rejects(() => provider.complete({ system: "s", user: "u" }), /no message content/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("GroqProvider.complete logs the complete request, response, and failures without credentials", async () => {
  const originalFetch = globalThis.fetch;
  const originalInfo = console.info;
  const originalError = console.error;
  const entries: unknown[] = [];
  console.info = ((entry: unknown) => entries.push(entry)) as typeof console.info;
  console.error = ((entry: unknown) => entries.push(entry)) as typeof console.error;

  try {
    globalThis.fetch = fakeFetchReturning({ choices: [{ message: { content: '{"scene":"cave"}' } }] });
    const provider = new GroqProvider("secret-api-key", () => "groq/compound");
    await provider.complete({ system: "system prompt", user: "user prompt", jsonMode: true });

    globalThis.fetch = fakeFetchReturning({ error: { message: "rate limited: Bearer secret-api-key" } }, false, 429);
    await assert.rejects(() => provider.complete({ system: "second system", user: "second user" }), /rate limited/);

    const logs = entries.map((entry) => JSON.parse(String(entry)) as Record<string, unknown>);
    assert.equal(logs.length, 4);
    assert.deepEqual(logs.map((log) => log.event), ["llm.request", "llm.response", "llm.request", "llm.error"]);
    assert.equal(logs[0].provider, "groq");
    assert.equal(logs[0].model, "groq/compound");
    assert.equal(logs[0].system, "system prompt");
    assert.equal(logs[0].user, "user prompt");
    assert.equal(logs[1].response, '{"scene":"cave"}');
    assert.equal(logs[3].error, "Groq request failed (429): rate limited: Bearer [REDACTED]");
    assert.equal(JSON.stringify(logs).includes("secret-api-key"), false);
  } finally {
    globalThis.fetch = originalFetch;
    console.info = originalInfo;
    console.error = originalError;
  }
});
