/**
 * Legacy deep links looked like /atmosphere/#campaign=X&session=Y&chunk=Z.
 * Express 302s /atmosphere -> /app/session, and per RFC 7231 the browser
 * keeps the original request's fragment across a redirect whose Location
 * has none, so the hash survives onto /app/session unchanged.
 * Converts that hash into search query parameters (?campaign=&session=&chunk=).
 */
export function redirectLegacyHash(hash: string, currentSearch = ""): string | null {
  if (!hash) return null;
  const trimmed = hash.trim();
  if (trimmed.length < 2) return null;
  const rawParams = trimmed.startsWith("#") ? trimmed.slice(1).trim() : trimmed;
  if (!rawParams) return null;
  const legacyParams = new URLSearchParams(rawParams);
  const keys = [...legacyParams.keys()].filter((k) => k.trim().length > 0);
  if (!keys.length) return null;
  const nextParams = new URLSearchParams(currentSearch);
  for (const [key, value] of legacyParams) {
    if (key.trim()) nextParams.set(key, value);
  }
  return `?${nextParams.toString()}`;
}

export const CURRENT_CAMPAIGN_KEY = "scenekiln.currentCampaignId";

/**
 * Resolves which campaign to select given localStorage state and available campaigns list.
 * Falls back to first campaign if stored ID is missing or no longer exists.
 */
export function resolveCurrentCampaignId(
  storedId: string | null,
  campaigns: Array<{ id: string }>,
): string | null {
  if (campaigns.length === 0) return null;
  if (storedId && campaigns.some((c) => c.id === storedId)) return storedId;
  return campaigns[0].id;
}

/**
 * Case-insensitive confirmation check for destructive operations (delete account, delete session).
 * Accepts any case and trims whitespace: "delete", "DELETE", "Delete", "  DeLeTe  ".
 */
export function isDeleteConfirmed(input: string): boolean {
  return input.trim().toLowerCase() === "delete";
}
