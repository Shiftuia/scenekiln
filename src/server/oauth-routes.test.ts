import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type ServerDeps } from "./server.js";
import { testPool } from "../testing/test-db.js";

async function bootServer(deps: Partial<ServerDeps>) {
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-oauth-boot-"));
  const app = createServer({
    campaignsDir: path.join(dir, "campaigns"),
    publicDir: path.resolve("public"),
    ...deps,
  } as ServerDeps);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    base: `http://127.0.0.1:${address.port}`,
    close: async () => {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("neither Google nor GitHub OAuth routes are mounted when oauth deps are absent (self-host / unconfigured hosted)", async () => {
  const pool = await testPool();
  const { base, close } = await bootServer({ pool });
  try {
    for (const path of ["/api/auth/google/start", "/api/auth/github/start"]) {
      const res = await fetch(`${base}${path}`, { redirect: "manual" });
      assert.equal(res.status, 404, `${path} must not be reachable with no oauth config`);
    }
  } finally {
    await close();
  }
});

test("only the configured provider's routes are mounted when just one has credentials", async () => {
  const pool = await testPool();
  const { base, close } = await bootServer({
    pool,
    oauth: { pool, google: { clientId: "g-id", clientSecret: "g-secret" }, publicBaseUrl: "http://localhost:9004" },
  });
  try {
    const google = await fetch(`${base}/api/auth/google/start`, { redirect: "manual" });
    assert.equal(google.status, 302);
    const github = await fetch(`${base}/api/auth/github/start`, { redirect: "manual" });
    assert.equal(github.status, 404);
  } finally {
    await close();
  }
});

test("Google start issues state/nonce/PKCE cookies and redirects to Google's consent screen with matching params", async () => {
  const pool = await testPool();
  const { base, close } = await bootServer({
    pool,
    oauth: { pool, google: { clientId: "g-id", clientSecret: "g-secret" }, publicBaseUrl: "http://localhost:9004" },
  });
  try {
    const res = await fetch(`${base}/api/auth/google/start`, { redirect: "manual" });
    assert.equal(res.status, 302);
    const location = new URL(res.headers.get("location")!);
    assert.equal(location.origin + location.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
    assert.equal(location.searchParams.get("client_id"), "g-id");
    assert.equal(location.searchParams.get("code_challenge_method"), "S256");
    assert.ok(location.searchParams.get("state"));
    assert.ok(location.searchParams.get("nonce"));
    const setCookie = res.headers.get("set-cookie") ?? "";
    assert.match(setCookie, /oauth_state=/);
    assert.match(setCookie, /oauth_verifier=/);
    assert.match(setCookie, /oauth_nonce=/);
  } finally {
    await close();
  }
});

test("Google callback with a mismatched/missing state cookie is rejected before any provider call, no session is set", async () => {
  const pool = await testPool();
  const { base, close } = await bootServer({
    pool,
    oauth: { pool, google: { clientId: "g-id", clientSecret: "g-secret" }, publicBaseUrl: "http://localhost:9004" },
  });
  try {
    const res = await fetch(`${base}/api/auth/google/callback?state=attacker-supplied&code=whatever`, { redirect: "manual" });
    assert.equal(res.status, 400);
    assert.equal(res.headers.get("set-cookie"), null);
  } finally {
    await close();
  }
});

test("GitHub callback with a mismatched state cookie is rejected before any provider call", async () => {
  const pool = await testPool();
  const { base, close } = await bootServer({
    pool,
    oauth: { pool, github: { clientId: "gh-id", clientSecret: "gh-secret" }, publicBaseUrl: "http://localhost:9004" },
  });
  try {
    const res = await fetch(`${base}/api/auth/github/callback?state=attacker-supplied&code=whatever`, { redirect: "manual" });
    assert.equal(res.status, 400);
    assert.equal(res.headers.get("set-cookie"), null);
  } finally {
    await close();
  }
});
