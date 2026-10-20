import { useCallback, useEffect, useRef, useState } from "react";
import { deleteJson, getJson, methodJson } from "../lib/api.js";
import type { RollcallStatusResponse } from "../lib/types.js";

/** Ported from refreshRollcallStatus()/rollcallStatusCache in public/control/index.html (ADR 0002). */
export function useRollcall(campaignId: string | null, sessionId: string | undefined) {
  const [status, setStatus] = useState<RollcallStatusResponse | null>(null);
  const request = useRef(0);

  const refresh = useCallback(async () => {
    if (!campaignId || !sessionId) {
      setStatus(null);
      return;
    }
    const id = ++request.current;
    try {
      const data = await getJson<RollcallStatusResponse>(`/api/campaigns/${campaignId}/sessions/${sessionId}/rollcall`);
      if (id === request.current) setStatus(data);
    } catch {
      if (id === request.current) setStatus(null);
    }
  }, [campaignId, sessionId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const reuse = useCallback(async () => {
    if (!campaignId || !sessionId || status?.previousSessionId == null) return;
    await methodJson("POST", `/api/campaigns/${campaignId}/sessions/${sessionId}/rollcall/reuse`, {
      fromSessionId: status.previousSessionId,
    });
    await refresh();
  }, [campaignId, sessionId, status?.previousSessionId, refresh]);

  const deleteSample = useCallback(async (characterId: string) => {
    if (!campaignId || !sessionId) return;
    await deleteJson(`/api/campaigns/${campaignId}/sessions/${sessionId}/rollcall/${characterId}`);
    await refresh();
  }, [campaignId, sessionId, refresh]);

  const deleteAllSamples = useCallback(async () => {
    if (!campaignId || !sessionId) return;
    await deleteJson(`/api/campaigns/${campaignId}/sessions/${sessionId}/rollcall`);
    await refresh();
  }, [campaignId, sessionId, refresh]);

  return { status, refresh, reuse, deleteSample, deleteAllSamples };
}
