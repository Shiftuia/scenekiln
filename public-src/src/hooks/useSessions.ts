import { useCallback, useEffect, useRef, useState } from "react";
import { getJson } from "../lib/api.js";
import type { SessionSummary } from "../lib/types.js";

const POLL_MS = 5_000;
const MAX_RETRY_MS = 60_000;

export function useSessions(campaignId: string | null) {
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [connectionLost, setConnectionLost] = useState(false);
  const request = useRef(0);
  const failures = useRef(0);

  const refresh = useCallback(async () => {
    if (!campaignId) {
      setSessions([]);
      setConnectionLost(false);
      return true;
    }
    const id = ++request.current;
    try {
      const list = await getJson<SessionSummary[]>(`/api/campaigns/${campaignId}/sessions`);
      if (id === request.current) {
        setSessions(list);
        setConnectionLost(false);
        failures.current = 0;
      }
      return true;
    } catch {
      if (id === request.current) {
        setConnectionLost(true);
        failures.current++;
      }
      return false;
    }
  }, [campaignId]);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    failures.current = 0;
    setSessions([]);
    setConnectionLost(false);
    const poll = async () => {
      await refresh();
      if (active && campaignId) {
        const delay = Math.min(POLL_MS * 2 ** failures.current, MAX_RETRY_MS);
        timer = setTimeout(poll, delay);
      }
    };
    void poll();
    return () => {
      active = false;
      request.current++;
      clearTimeout(timer);
    };
  }, [campaignId, refresh]);

  return { sessions, refresh, connectionLost };
}
