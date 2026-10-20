import { useCallback, useEffect, useState } from "react";
import { getJson, patchJson } from "../lib/api.js";

export interface AnalyticsConsent {
  optIn: boolean | null;
  consentAt: string | null;
  distinctId: string;
}

/**
 * Account-level PostHog opt-in. Only ever fetched when
 * the caller already knows settings.analyticsAvailable is true — a
 * self-host/no-key deployment never calls this, so GET /api/account/analytics-consent's
 * 404 for that case is a safety net, not the primary gate.
 */
export function useAnalyticsConsent(enabled: boolean) {
  const [consent, setConsent] = useState<AnalyticsConsent | null>(null);

  const reload = useCallback(async () => {
    if (!enabled) return;
    const c = await getJson<AnalyticsConsent>("/api/account/analytics-consent");
    setConsent(c);
    return c;
  }, [enabled]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const setOptIn = useCallback(
    async (optIn: boolean) => {
      const c = await patchJson("/api/account/analytics-consent", { optIn });
      setConsent(c);
      return c as AnalyticsConsent;
    },
    [],
  );

  return { consent, reload, setOptIn };
}
