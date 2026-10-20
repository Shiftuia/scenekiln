import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { once } from "node:events";
import { attachOwner, SelfHostIdentityProvider, resolveAccountId } from "../identity/identity.js";
import { testPool } from "../testing/test-db.js";
import { getByokApiKey } from "./store.js";
import { mountByokRoutes } from "./oauth-routes.js";

/**
 * `SelfHostIdentityProvider` always resolves req.owner to the fixed "local"
 * ownerId — good enough to prove the auth gate/success/failure branches
 * without also standing up a full hosted-mode session cookie flow (that's
 * covered by session.test.ts / oauth-account.test.ts already).
 */
const OPENROUTER_KEY_EXCHANGE_URL = "https://openrouter.ai/api/v1/auth/keys";

/**
 * Mocks only the outbound call the route handler itself makes to
 * OpenRouter; every other fetch (this test's own HTTP calls to the local
 * test server) passes through to the real fetch, otherwise mocking
 * globalThis.fetch wholesale would also swallow the test's own requests.
 */
function mockOpenRouterExchange(mockResponse: () => Promise<unknown> | unknown): typeof fetch {
  const realFetch = globalThis.fetch;
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
    if (url === OPENROUTER_KEY_EXCHANGE_URL) return mockResponse() as Promise<Response>;
    return realFetch(input, init);
  }) as typeof fetch;
}

async function startTestServer() {
  const pool = await testPool();
  const app = express();
  app.use(express.json());
  app.use(attachOwner(new SelfHostIdentityProvider()));
  mountByokRoutes(app, pool);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("expected a network address");
  return { pool, server, base: `http://127.0.0.1:${address.port}` };
}

test("POST /exchange rejects a missing code/codeVerifier with 400 before ever calling fetch", async () => {
  const { server, base } = await startTestServer();
  const originalFetch = globalThis.fetch;
  let fetchCalled = false;
  globalThis.fetch = mockOpenRouterExchange(() => { fetchCalled = true; throw new Error("must not be called"); });
  try {
    const res = await fetch(`${base}/api/account/openrouter-key/exchange`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: "" }),
    });
    assert.equal(res.status, 400);
    assert.equal(fetchCalled, false);
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("POST /exchange stores the key on a successful OpenRouter exchange, and GET reports it connected with last4 (never the raw key)", async () => {
  process.env.BYOK_ENCRYPTION_KEY = "b".repeat(64);
  const { server, pool, base } = await startTestServer();
  const originalFetch = globalThis.fetch;
  const testKey = "fake-openrouter-test-key-1234";
  globalThis.fetch = mockOpenRouterExchange(() => ({ ok: true, json: async () => ({ key: testKey }) }));
  try {
    const exchangeRes = await fetch(`${base}/api/account/openrouter-key/exchange`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "auth-code", codeVerifier: "verifier" }),
    });
    assert.equal(exchangeRes.status, 200);
    assert.deepEqual(await exchangeRes.json(), { ok: true });

    const accountId = resolveAccountId("local");
    const stored = await getByokApiKey(pool, accountId);
    assert.equal(stored, testKey);

    const statusRes = await fetch(`${base}/api/account/openrouter-key`);
    const status = await statusRes.json() as { connected: boolean; keyLast4?: string };
    assert.equal(status.connected, true);
    assert.equal(status.keyLast4, testKey.slice(-4));
    assert.equal(JSON.stringify(status).includes(testKey), false, "the raw key must never be echoed back in the status response");
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.BYOK_ENCRYPTION_KEY;
    await pool.query("DELETE FROM byok_keys WHERE account_id = $1", [resolveAccountId("local")]);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("POST /exchange returns 502 and stores nothing when OpenRouter's exchange call fails", async () => {
  process.env.BYOK_ENCRYPTION_KEY = "c".repeat(64);
  const { server, pool, base } = await startTestServer();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = mockOpenRouterExchange(() => ({ ok: false, status: 400, text: async () => "invalid_grant" }));
  try {
    const res = await fetch(`${base}/api/account/openrouter-key/exchange`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "bad-code", codeVerifier: "verifier" }),
    });
    assert.equal(res.status, 502);
    const body = await res.json() as { ok: boolean; error: string };
    assert.equal(body.ok, false);
    assert.match(body.error, /400/);

    const stored = await getByokApiKey(pool, resolveAccountId("local"));
    assert.equal(stored, undefined, "a failed exchange must never leave a key stored");
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.BYOK_ENCRYPTION_KEY;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("POST /exchange fails loudly with 500 (never storing plaintext) when BYOK_ENCRYPTION_KEY is misconfigured", async () => {
  delete process.env.BYOK_ENCRYPTION_KEY;
  const { server, pool, base } = await startTestServer();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = mockOpenRouterExchange(() => ({ ok: true, json: async () => ({ key: "fake-openrouter-key-should-not-persist" }) }));
  try {
    const res = await fetch(`${base}/api/account/openrouter-key/exchange`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "auth-code", codeVerifier: "verifier" }),
    });
    assert.equal(res.status, 500);
    const body = await res.json() as { ok: boolean; error: string };
    assert.match(body.error, /BYOK_ENCRYPTION_KEY/);

    const stored = await pool.query("SELECT 1 FROM byok_keys WHERE account_id = $1", [resolveAccountId("local")]);
    assert.equal(stored.rowCount, 0);
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("DELETE /openrouter-key disconnects: status flips to not-connected and the row is gone", async () => {
  process.env.BYOK_ENCRYPTION_KEY = "d".repeat(64);
  const { server, pool, base } = await startTestServer();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = mockOpenRouterExchange(() => ({ ok: true, json: async () => ({ key: "fake-openrouter-test-key-todelete" }) }));
  try {
    await fetch(`${base}/api/account/openrouter-key/exchange`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "auth-code", codeVerifier: "verifier" }),
    });
    const delRes = await fetch(`${base}/api/account/openrouter-key`, { method: "DELETE" });
    assert.equal(delRes.status, 200);

    const status = await (await fetch(`${base}/api/account/openrouter-key`)).json() as { connected: boolean };
    assert.equal(status.connected, false);
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.BYOK_ENCRYPTION_KEY;
    await pool.query("DELETE FROM byok_keys WHERE account_id = $1", [resolveAccountId("local")]);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
