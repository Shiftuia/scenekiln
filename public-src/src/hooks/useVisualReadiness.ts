import { useCallback, useEffect, useRef, useState } from "react";
import { call, getJson } from "../lib/api.js";
import type { VisualReadiness } from "../lib/types.js";

/**
 * Ported from refreshVisualReadiness()/the 'visual-state' SSE listener in
 * public/control/index.html.
 *
 * Reads its events off the tab's single shared stream (useSessionEvents,
 * audit INT-05) instead of opening a second EventSource for the same campaign.
 */
export function useVisualReadiness(campaignId: string | null, subscribe: (type: string, cb: (event: MessageEvent) => void) => () => void) {
  const [readiness, setReadiness] = useState<(VisualReadiness & { campaignId: string }) | null>(null);
  const request = useRef(0);

  const refresh = useCallback(async () => {
    if (!campaignId) return;
    const id = ++request.current;
    try {
      const data = await getJson<VisualReadiness>(`/api/campaigns/${campaignId}/readiness`);
      if (id === request.current) setReadiness({ ...data, campaignId });
    } catch {
      if (id === request.current) setReadiness(null);
    }
  }, [campaignId]);

  useEffect(() => {
    setReadiness(null);
    void refresh();
  }, [campaignId, refresh]);

  useEffect(() => {
    if (!campaignId) return;
    const offVisualState = subscribe("visual-state", (event) => {
      const data = JSON.parse(event.data);
      if (data.campaignId === campaignId) void refresh();
    });
    const offOpen = subscribe("open", () => void refresh());
    return () => {
      offVisualState();
      offOpen();
    };
  }, [campaignId, refresh, subscribe]);

  const retryVisuals = useCallback(async () => {
    if (!campaignId) return;
    const result = await call(`/api/campaigns/${campaignId}/visuals/retry`);
    if (result?.error) throw new Error(result.error);
    await refresh();
  }, [campaignId, refresh]);

  return { readiness, refresh, retryVisuals };
}