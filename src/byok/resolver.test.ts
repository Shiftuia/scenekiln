import { test } from "node:test";
import assert from "node:assert/strict";
import { makeOpenRouterKeyResolver } from "./resolver.js";

function fakePool(byokKeyRow: { ciphertext: Buffer; iv: Buffer; auth_tag: Buffer } | undefined) {
  return {
    query: async () => ({ rows: byokKeyRow ? [byokKeyRow] : [] }),
  } as unknown as import("pg").Pool;
}

test("resolver falls back to the platform key when the account has no BYOK key", async () => {
  const resolve = makeOpenRouterKeyResolver(fakePool(undefined), "platform-key");
  assert.equal(await resolve("local"), "platform-key");
});

test("resolver falls back to the platform key when ownerId is unset", async () => {
  const resolve = makeOpenRouterKeyResolver(fakePool(undefined), "platform-key");
  assert.equal(await resolve(undefined), "platform-key");
});

test("resolver uses the account's BYOK key when one is stored", async () => {
  process.env.BYOK_ENCRYPTION_KEY = "b".repeat(64);
  try {
    const { encryptSecret } = await import("./crypto.js");
    const encrypted = encryptSecret("sk-or-v1-user-key");
    const resolve = makeOpenRouterKeyResolver(
      fakePool({ ciphertext: encrypted.ciphertext, iv: encrypted.iv, auth_tag: encrypted.authTag }),
      "platform-key",
    );
    assert.equal(await resolve("local"), "sk-or-v1-user-key");
  } finally {
    delete process.env.BYOK_ENCRYPTION_KEY;
  }
});
