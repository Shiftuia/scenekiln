import { resolveAccountId, SELF_HOST_OWNER_ID } from "../identity/identity.js";

/** Stable pseudonymous OpenRouter user id; never send names or emails. */
export function openRouterUserId(ownerId?: string): string {
  return `scenekiln-account-${resolveAccountId(ownerId ?? SELF_HOST_OWNER_ID)}`;
}
