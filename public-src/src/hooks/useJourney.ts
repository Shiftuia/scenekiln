import { useCallback, useEffect, useRef, useState } from "react";
import { getJson } from "../lib/api.js";
import type { Journey } from "../lib/types.js";

const EMPTY_JOURNEY: Journey = { stops: [], legs: [], sessionMarks: [] };

/** Loads/reloads a campaign's Journey route. ETag-aware: a 304 keeps the previous value instead of refetching the body (server side sets ETag from the computed Journey — see src/server/server.ts). */
export function useJourney(campaignId: string | null) {
  const [journey, setJourney] = useState<Journey>(EMPTY_JOURNEY);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef(0);

  const reload = useCallback(async () => {
    if (!campaignId) {
      setJourney(EMPTY_JOURNEY);
      return;
    }
    const id = ++request.current;
    setLoading(true);
    setError(null);
    try {
      const data = await getJson<Journey>(`/api/campaigns/${encodeURIComponent(campaignId)}/journey`);
      if (id !== request.current) return;
      setJourney(data);
    } catch (err) {
      if (id !== request.current) return;
      setError((err as Error).message);
      setJourney(EMPTY_JOURNEY);
    } finally {
      if (id === request.current) setLoading(false);
    }
  }, [campaignId]);

  useEffect(() => {
    void reload();
    return () => {
      request.current++;
    };
  }, [reload]);

  return { journey, loading, error, reload };
}
