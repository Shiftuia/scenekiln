import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;

/**
 * Lazily read: self-host deployments that never enable BYOK must not be
 * required to set this. A BYOK request without it fails loudly (500, see
 * oauth-routes.ts) rather than silently storing plaintext.
 */
function masterKey(): Buffer {
  const raw = process.env.BYOK_ENCRYPTION_KEY;
  if (!raw || raw.length !== 64) {
    throw new Error("BYOK_ENCRYPTION_KEY must be set to 64 hex characters (32 bytes). Generate one with: openssl rand -hex 32");
  }
  return Buffer.from(raw, "hex");
}

export interface EncryptedSecret {
  ciphertext: Buffer;
  iv: Buffer;
  authTag: Buffer;
}

/** Fresh random IV per call — never reuse an IV with the same key under AES-GCM. */
export function encryptSecret(plaintext: string): EncryptedSecret {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, masterKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return { ciphertext, iv, authTag: cipher.getAuthTag() };
}

/** Throws if authTag doesn't verify (tampered/corrupted row, or wrong master key after a rotation) — never returns a silently-wrong plaintext. */
export function decryptSecret(secret: EncryptedSecret): string {
  const decipher = createDecipheriv(ALGORITHM, masterKey(), secret.iv);
  decipher.setAuthTag(secret.authTag);
  return Buffer.concat([decipher.update(secret.ciphertext), decipher.final()]).toString("utf8");
}
