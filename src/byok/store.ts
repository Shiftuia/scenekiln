import type pg from "pg";
import { encryptSecret, decryptSecret } from "./crypto.js";

export interface ByokStatus {
  connected: boolean;
  keyLast4?: string;
  connectedAt?: string;
}

/** Persists an account's OpenRouter key, encrypted. Overwrites any previous key for the account (reconnecting replaces, not appends). */
export async function storeByokApiKey(pool: pg.Pool, accountId: number, apiKey: string): Promise<void> {
  const { ciphertext, iv, authTag } = encryptSecret(apiKey);
  const last4 = apiKey.slice(-4);
  await pool.query(
    `INSERT INTO byok_keys (account_id, ciphertext, iv, auth_tag, key_last4, connected_at)
     VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT (account_id) DO UPDATE SET ciphertext = $2, iv = $3, auth_tag = $4, key_last4 = $5, connected_at = now()`,
    [accountId, ciphertext, iv, authTag, last4],
  );
}

/** Decrypted key for provider calls. Undefined = no BYOK key connected for this account (caller falls back to the platform key). */
export async function getByokApiKey(pool: pg.Pool, accountId: number): Promise<string | undefined> {
  const result = await pool.query<{ ciphertext: Buffer; iv: Buffer; auth_tag: Buffer }>(
    "SELECT ciphertext, iv, auth_tag FROM byok_keys WHERE account_id = $1",
    [accountId],
  );
  const row = result.rows[0];
  if (!row) return undefined;
  return decryptSecret({ ciphertext: row.ciphertext, iv: row.iv, authTag: row.auth_tag });
}

/** Status for the account settings UI — never the key itself, only its last 4 characters. */
export async function getByokStatus(pool: pg.Pool, accountId: number): Promise<ByokStatus> {
  const result = await pool.query<{ key_last4: string; connected_at: Date }>(
    "SELECT key_last4, connected_at FROM byok_keys WHERE account_id = $1",
    [accountId],
  );
  const row = result.rows[0];
  if (!row) return { connected: false };
  return { connected: true, keyLast4: row.key_last4, connectedAt: row.connected_at.toISOString() };
}

/** Disconnects immediately: the resolver (resolver.ts) reads this table fresh on every call, so nothing is cached to invalidate. */
export async function deleteByokApiKey(pool: pg.Pool, accountId: number): Promise<void> {
  await pool.query("DELETE FROM byok_keys WHERE account_id = $1", [accountId]);
}
