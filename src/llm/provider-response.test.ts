import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { config } from "../config.js";
import { openRouterClient } from "../openrouter/client.js";
import { groqClient } from "../groq/client.js";
import { isTransientProviderError } from "./chat-body.js";

const calls = [
  { name: "OpenRouter chat", run: () => openRouterClient.chatCompletion("test-key", { model: "test" }) },
  { name: "OpenRouter transcription", run: () => openRouterClient.transcribeAudio("test-key", { model: "test" }) },
  { name: "OpenRouter speech", run: () => openRouterClient.synthesizeSpeech("test-key", { model: "test" }) },
  { name: "Groq chat", run: () => groqClient.chatCompletion("test-key", { model: "test" }) },
  { name: "Groq transcription", run: () => groqClient.transcribeAudio("test-key", new FormData()) },
];

for (const call of calls) {
  for (const status of [200, 503]) {
    test(`${call.name}: deadline covers stalled ${status} body`, async (t) => {
      const originalPaidCalls = config.paidCallsEnabled;
      config.paidCallsEnabled = true;
      t.after(() => { config.paidCallsEnabled = originalPaidCalls; });
      const server = createServer((req, res) => {
        req.resume();
        res.writeHead(status, { "content-type": "application/json" });
        res.write("{");
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      t.after(() => { server.closeAllConnections(); server.close(); });
      const address = server.address();
      assert(address && typeof address === "object");
      const realFetch = globalThis.fetch;
      let receivedHeaders = false;
      t.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => {
        const res = await realFetch(`http://127.0.0.1:${address.port}`, init);
        receivedHeaders = true;
        return res;
      });
      const realSetTimeout = globalThis.setTimeout;
      t.mock.method(globalThis, "setTimeout", (callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
        realSetTimeout(callback, ms === 120_000 ? 150 : ms, ...args));
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      try {
        await assert.rejects(Promise.race([
          call.run(),
          new Promise((_, reject) => { watchdog = realSetTimeout(() => reject(new Error("body remained pending past deadline")), 1000); }),
        ]), (error: unknown) => {
          assert(error instanceof Error);
          assert.match(error.message, /timed out after 120s/);
          assert.equal(isTransientProviderError(error), true);
          return true;
        });
        assert.equal(receivedHeaders, true);
      } finally {
        clearTimeout(watchdog);
      }
    });
  }
}

for (const call of calls.filter((call) => !call.name.endsWith("speech"))) {
  test(`${call.name}: truncated 200 JSON is a retryable provider error`, async (t) => {
    const originalPaidCalls = config.paidCallsEnabled;
    config.paidCallsEnabled = true;
    t.after(() => { config.paidCallsEnabled = originalPaidCalls; });
    t.mock.method(globalThis, "fetch", async () => new Response('{"cho', { status: 200 }));
    await assert.rejects(call.run(), (error: unknown) => {
      assert(error instanceof Error);
      assert(!(error instanceof TypeError));
      assert.match(error.message, /(?:OpenRouter|Groq).*invalid JSON/i);
      assert.equal(isTransientProviderError(error), true);
      return true;
    });
  });
}

test("OpenRouter generation cost: ten-second deadline covers stalled body and stays best-effort", async (t) => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.write("{");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert(address && typeof address === "object");
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (_input: unknown, init?: RequestInit) => realFetch(`http://127.0.0.1:${address.port}`, init));
  const realSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
    realSetTimeout(callback, ms === 10_000 ? 150 : ms, ...args));
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      openRouterClient.getGenerationCost("test-key", "generation-id"),
      new Promise((_, reject) => { watchdog = realSetTimeout(() => reject(new Error("cost lookup remained pending past deadline")), 1000); }),
    ]);
    assert.equal(result, undefined);
  } finally {
    clearTimeout(watchdog);
  }
});

test("OpenRouter generation cost polls when stats are initially 404 (OR-10)", async (t) => {
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async () => {
    attempts++;
    if (attempts === 1) {
      return new Response(JSON.stringify({ error: { message: "Not found", code: 404 } }), { status: 404 });
    }
    return new Response(JSON.stringify({ data: { total_cost: 0.005 } }), { status: 200 });
  });

  const cost = await openRouterClient.getGenerationCost("test-key", "gen-123", { pollDelaysMs: [1, 1] });
  assert.equal(cost, 0.005);
  assert.equal(attempts, 2);
});


for (const call of calls) {
  test(`${call.name}: non-JSON error body detail survives into the error (OR-09)`, async (t) => {
    const originalPaidCalls = config.paidCallsEnabled;
    config.paidCallsEnabled = true;
    t.after(() => { config.paidCallsEnabled = originalPaidCalls; });
    t.mock.method(globalThis, "fetch", async () =>
      new Response("<html><body>502 Bad Gateway from upstream</body></html>", { status: 502, headers: { "content-type": "text/html" } }));
    await assert.rejects(call.run(), (error: unknown) => {
      assert(error instanceof Error);
      assert.match(error.message, /\(502\)/);
      assert.match(error.message, /Bad Gateway from upstream/);
      return true;
    });
  });
}
