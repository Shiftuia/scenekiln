import { useCallback, useEffect, useRef, useState } from "react";
import type { SessionStateSnapshot } from "../lib/types.js";
import { isConnectionStale } from "../components/session/session-transport-logic.js";

export type ConnStatus = "connecting" | "live" | "stale" | "down";

type StreamListener = (event: MessageEvent) => void;

/**
 * Ported from connectEvents()/setConnIndicator() in public/control/index.html.
 * Scoped to one campaign — the server keys its live session state by
 * campaignId (see SessionRegistry), so both /api/state and /events require
 * ?campaignId and only ever reflect that campaign's own recording.
 *
 * Owns the tab's only EventSource (audit INT-05): HTTP/1.1 allows 6
 * connections per origin, so a second stream for the same campaign starved
 * the app's fetches at 3+ tabs. Named events are fanned out to `subscribe`
 * consumers instead.
 */
export function useSessionEvents(campaignId: string | null) {
  const [state, setState] = useState<SessionStateSnapshot | null>(null);
  const [connStatus, setConnStatus] = useState<ConnStatus>("connecting");
  const lastEventAt = useRef(0);
  const es = useRef<EventSource | null>(null);
  const listeners = useRef(new Map<string, Set<StreamListener>>());

  /** Subscribe to a named /events event; returns an unsubscribe. Survives campaign switches. */
  const subscribe = useCallback((type: string, cb: StreamListener) => {
    let set = listeners.current.get(type);
    if (!set) listeners.current.set(type, (set = new Set()));
    set.add(cb);
    es.current?.addEventListener(type, cb as EventListener);
    return () => {
      set!.delete(cb);
      es.current?.removeEventListener(type, cb as EventListener);
    };
  }, []);

  useEffect(() => {
    setState(null);
    setConnStatus("connecting");
    if (!campaignId) return;
    let cancelled = false;
    fetch(`/api/state?campaignId=${encodeURIComponent(campaignId)}`)
      .then((r) => r.json())
      .then((s) => {
        if (!cancelled) setState(s);
      })
      .catch(() => {});

    const stream = new EventSource(`/events?campaignId=${encodeURIComponent(campaignId)}`);
    es.current = stream;
    for (const [type, set] of listeners.current) for (const cb of set) stream.addEventListener(type, cb as EventListener);
    // The server pings a named "heartbeat" event every 10s on an otherwise-quiet
    // connection (server.ts /events) — it must count as liveness just like a
    // business event, or an idle-but-connected session reads as stale after 30s.
    stream.addEventListener("heartbeat", () => {
      lastEventAt.current = Date.now();
      setConnStatus((prev) => (prev === "down" ? prev : "live"));
    });
    stream.onopen = () => setConnStatus("live");
    stream.onmessage = (e) => {
      lastEventAt.current = Date.now();
      setConnStatus("live");
      setState(JSON.parse(e.data));
    };
    stream.onerror = () => setConnStatus("down");

    const staleCheck = setInterval(() => {
      if (!lastEventAt.current) return;
      setConnStatus((prev) => (prev === "down" ? prev : isConnectionStale(lastEventAt.current) ? "stale" : "live"));
    }, 5000);

    return () => {
      cancelled = true;
      es.current = null;
      stream.close();
      clearInterval(staleCheck);
    };
  }, [campaignId]);

  return { state, setState, connStatus, subscribe };
}