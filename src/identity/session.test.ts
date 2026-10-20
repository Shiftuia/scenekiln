import { test } from "node:test";
import assert from "node:assert/strict";
import { hashToken, createSession, resolveSessionToken, deleteSession, parseSessionCookie, sessionCookieHeader, clearSessionCookieHeader, secureCookieAttribute } from "./session.js";
import { config } from "../config.js";
import { testPool } from "../testing/test-db.js";

async function createAccount(pool: Awaited<ReturnType<typeof testPool>>): Promise<number> {
  const result = await pool.query<{ id: string }>("INSERT INTO accounts (email) VALUES ($1) RETURNING id", [`session-${crypto.randomUUID()}@example.test`]);
  return Number(result.rows[0].id);
}

test("createSession + resolveSessionToken round-trip a fresh token to its account", async () => {
  const pool = await testPool();
  const accountId = await createAccount(pool);
  const token = await createSession(pool, accountId);
  assert.equal(await resolveSessionToken(pool, token), accountId);
});

test("resolveSessionToken rejects an unknown token", async () => {
  const pool = await testPool();
  assert.equal(await resolveSessionToken(pool, "not-a-real-token"), undefined);
});

test("deleteSession revokes a token immediately (logout)", async () => {
  const pool = await testPool();
  const accountId = await createAccount(pool);
  const token = await createSession(pool, accountId);
  await deleteSession(pool, token);
  assert.equal(await resolveSessionToken(pool, token), undefined);
});

test("hashToken is deterministic and never returns the raw token", () => {
  const token = "raw-token-value";
  const hashed = hashToken(token);
  assert.equal(hashed, hashToken(token));
  assert.notEqual(hashed, token);
});

test("parseSessionCookie extracts the session token among other cookies; sessionCookieHeader/clearSessionCookieHeader round-trip it", () => {
  const header = sessionCookieHeader("abc123");
  assert.match(header, /^dnd_session=abc123;/);
  assert.equal(parseSessionCookie(`foo=bar; ${header.split(";")[0]}; baz=qux`), "abc123");
  assert.equal(parseSessionCookie(undefined), undefined);
  assert.equal(parseSessionCookie("foo=bar"), undefined);
  assert.match(clearSessionCookieHeader(), /Max-Age=0/);
});

test("secureCookieAttribute adds Secure in hosted mode or with an https:// PUBLIC_BASE_URL, never on plain local HTTP self-host", () => {
  const originalMode = config.deploymentMode;
  const originalBaseUrl = config.publicBaseUrl;
  try {
    config.deploymentMode = "self-host";
    config.publicBaseUrl = "http://localhost:9004";
    assert.equal(secureCookieAttribute(), "");
    assert.doesNotMatch(sessionCookieHeader("tok"), /Secure/);
    assert.doesNotMatch(clearSessionCookieHeader(), /Secure/);

    config.deploymentMode = "hosted";
    config.publicBaseUrl = "http://localhost:9004"; // hosted mode alone is enough, even without https in this field
    assert.equal(secureCookieAttribute(), "; Secure");
    assert.match(sessionCookieHeader("tok"), /; Secure/);
    assert.match(clearSessionCookieHeader(), /; Secure/);

    config.deploymentMode = "self-host";
    config.publicBaseUrl = "https://scenekiln.example.com";
    assert.equal(secureCookieAttribute(), "; Secure");
    assert.match(sessionCookieHeader("tok"), /; Secure/);
  } finally {
    config.deploymentMode = originalMode;
    config.publicBaseUrl = originalBaseUrl;
  }
});
