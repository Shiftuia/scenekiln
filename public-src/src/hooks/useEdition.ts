import { useEffect, useState } from "react";
import { getJson } from "../lib/api.js";
import type { EditionInfo } from "../lib/types.js";

/**
 * GET /api/edition — unauthenticated, hosted or self-host alike. Exists
 * because GET /api/settings is operator-only and 403s for a hosted
 * account (see docs/analytics.md and security-route-registry.ts), so the
 * analytics consent gate in App.tsx/SettingsTab needs a separate source
 * for deploymentMode/analyticsAvailable/posthogKey.
 */
export function useEdition() {
  const [edition, setEdition] = useState<EditionInfo | null>(null);

  useEffect(() => {
    void getJson<EditionInfo>("/api/edition").then(setEdition).catch(() => undefined);
  }, []);

  return edition;
}
