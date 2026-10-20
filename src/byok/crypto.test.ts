import { test } from "node:test";
import assert from "node:assert/strict";
import { encryptSecret, decryptSecret } from "./crypto.js";

const KEY = "a".repeat(64);

test("round-trips a secret through encrypt/decrypt", () => {
  process.env.BYOK_ENCRYPTION_KEY = KEY;
  try {
    const encrypted = encryptSecret("sk-or-v1-super-secret");
    assert.equal(decryptSecret(encrypted), "sk-or-v1-super-secret");
  } finally {
    delete process.env.BYOK_ENCRYPTION_KEY;
  }
});

test("two encryptions of the same plaintext use different IVs and ciphertext", () => {
  process.env.BYOK_ENCRYPTION_KEY = KEY;
  try {
    const a = encryptSecret("same-secret");
    const b = encryptSecret("same-secret");
    assert.notDeepEqual(a.iv, b.iv);
    assert.notDeepEqual(a.ciphertext, b.ciphertext);
  } finally {
    delete process.env.BYOK_ENCRYPTION_KEY;
  }
});

test("decrypt throws (does not silently return garbage) when the auth tag doesn't verify", () => {
  process.env.BYOK_ENCRYPTION_KEY = KEY;
  try {
    const encrypted = encryptSecret("sk-or-v1-super-secret");
    // XOR, not an overwrite: AES-GCM ciphertext is random, so byte 0 is
    // already 0x00 about 1 run in 255 — writing 0 there is a no-op, decrypt
    // succeeds and this test flakes (measured 0.393%).
    const ciphertext = Buffer.from(encrypted.ciphertext);
    ciphertext[0] ^= 0xff;
    const tampered = { ...encrypted, ciphertext };
    assert.throws(() => decryptSecret(tampered));
  } finally {
    delete process.env.BYOK_ENCRYPTION_KEY;
  }
});

test("encrypt throws a clear error when BYOK_ENCRYPTION_KEY is unset, never stores plaintext", () => {
  delete process.env.BYOK_ENCRYPTION_KEY;
  assert.throws(() => encryptSecret("sk-or-v1-super-secret"), /BYOK_ENCRYPTION_KEY/);
});

test("encrypt throws when BYOK_ENCRYPTION_KEY is the wrong length", () => {
  process.env.BYOK_ENCRYPTION_KEY = "too-short";
  try {
    assert.throws(() => encryptSecret("sk-or-v1-super-secret"), /BYOK_ENCRYPTION_KEY/);
  } finally {
    delete process.env.BYOK_ENCRYPTION_KEY;
  }
});
