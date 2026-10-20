import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPair as genPairCb, sign as cryptoSign } from "node:crypto";
import { promisify } from "node:util";
import { generatePkce, readCookie, oauthCookieHeader, clearOauthCookieHeader, verifyGoogleIdToken } from "./oauth.js";

const generateKeyPair = promisify(genPairCb);

test("generatePkce produces a challenge that is the SHA-256(verifier), base64url", () => {
  const { verifier, challenge } = generatePkce();
  const expected = createHash("sha256").update(verifier).digest("base64url");
  assert.equal(challenge, expected);
  assert.notEqual(verifier, challenge);
});

test("oauthCookieHeader/clearOauthCookieHeader/readCookie round-trip a value among other cookies", () => {
  const header = oauthCookieHeader("oauth_state", "abc 123", "/api/auth");
  assert.match(header, /^oauth_state=abc%20123;/);
  assert.match(header, /HttpOnly/);
  assert.match(header, /SameSite=Lax/);
  const cookieLine = header.split(";")[0];
  assert.equal(readCookie(`foo=bar; ${cookieLine}; baz=qux`, "oauth_state"), "abc 123");
  assert.equal(readCookie(undefined, "oauth_state"), undefined);
  assert.match(clearOauthCookieHeader("oauth_state", "/api/auth"), /Max-Age=0/);
});

function base64url(input: Buffer): string {
  return input.toString("base64url");
}

async function signGoogleIdToken(claims: Record<string, unknown>, opts: { kid: string; wrongKey?: boolean }) {
  const pair = await generateKeyPair("rsa", { modulusLength: 2048 });
  const header = { alg: "RS256", kid: opts.kid };
  const signingInput = `${base64url(Buffer.from(JSON.stringify(header)))}.${base64url(Buffer.from(JSON.stringify(claims)))}`;
  const signingKey = opts.wrongKey ? (await generateKeyPair("rsa", { modulusLength: 2048 })).privateKey : pair.privateKey;
  const signature = cryptoSign("RSA-SHA256", Buffer.from(signingInput), signingKey);
  const jwt = `${signingInput}.${base64url(signature)}`;
  const jwk = pair.publicKey.export({ format: "jwk" }) as { n: string; e: string; kty: string };
  return { jwt, jwk: { ...jwk, kid: opts.kid, alg: "RS256" } };
}

test("verifyGoogleIdToken accepts a correctly signed token matching aud/iss/nonce", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const claims = { sub: "12345", email: "a@example.test", email_verified: true, aud: "client-abc", iss: "https://accounts.google.com", exp: nowSec + 300, nonce: "n-1" };
  const { jwt, jwk } = await signGoogleIdToken(claims, { kid: "key-1" });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => ({ ok: true, json: async () => ({ keys: [jwk] }) })) as unknown as typeof fetch;
  try {
    const result = await verifyGoogleIdToken(jwt, { clientId: "client-abc", expectedNonce: "n-1" });
    assert.equal(result.sub, "12345");
    assert.equal(result.email, "a@example.test");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("verifyGoogleIdToken rejects a token signed by the wrong key", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const claims = { sub: "12345", email: "a@example.test", email_verified: true, aud: "client-abc", iss: "https://accounts.google.com", exp: nowSec + 300, nonce: "n-1" };
  const { jwt, jwk } = await signGoogleIdToken(claims, { kid: "key-1", wrongKey: true });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => ({ ok: true, json: async () => ({ keys: [jwk] }) })) as unknown as typeof fetch;
  try {
    await assert.rejects(() => verifyGoogleIdToken(jwt, { clientId: "client-abc", expectedNonce: "n-1" }), /signature verification failed/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("verifyGoogleIdToken rejects a wrong nonce, wrong audience, and an expired token", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const base = { sub: "12345", email: "a@example.test", email_verified: true, iss: "https://accounts.google.com" };
  const originalFetch = globalThis.fetch;
  try {
    const wrongNonce = await signGoogleIdToken({ ...base, aud: "client-abc", exp: nowSec + 300, nonce: "n-attacker" }, { kid: "k" });
    globalThis.fetch = (async () => ({ ok: true, json: async () => ({ keys: [wrongNonce.jwk] }) })) as unknown as typeof fetch;
    await assert.rejects(() => verifyGoogleIdToken(wrongNonce.jwt, { clientId: "client-abc", expectedNonce: "n-expected" }), /nonce/);

    const wrongAud = await signGoogleIdToken({ ...base, aud: "someone-elses-client", exp: nowSec + 300, nonce: "n-1" }, { kid: "k2" });
    globalThis.fetch = (async () => ({ ok: true, json: async () => ({ keys: [wrongAud.jwk] }) })) as unknown as typeof fetch;
    await assert.rejects(() => verifyGoogleIdToken(wrongAud.jwt, { clientId: "client-abc", expectedNonce: "n-1" }), /audience/);

    const expired = await signGoogleIdToken({ ...base, aud: "client-abc", exp: nowSec - 60, nonce: "n-1" }, { kid: "k3" });
    globalThis.fetch = (async () => ({ ok: true, json: async () => ({ keys: [expired.jwk] }) })) as unknown as typeof fetch;
    await assert.rejects(() => verifyGoogleIdToken(expired.jwt, { clientId: "client-abc", expectedNonce: "n-1" }), /expired/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
