import type pg from "pg";
import { resolveAccountId } from "../identity/identity.js";
import { getByokApiKey } from "./store.js";

/**
 * Per-request OpenRouter key resolution: an account's own connected BYOK
 * key when it has one, else the platform key. No caching — a key
 * disconnected via DELETE /api/account/openrouter-key must stop being used
 * on the very next call, not after some TTL.
 */
export function makeOpenRouterKeyResolver(pool: pg.Pool, platformApiKey: string): (ownerId?: string) => Promise<string> {
  return async (ownerId?: string) => {
    if (!ownerId) return platformApiKey;
    const accountId = resolveAccountId(ownerId);
    const byokKey = await getByokApiKey(pool, accountId);
    return byokKey ?? platformApiKey;
  };
}
