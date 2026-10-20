import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

/**
 * Report item 1 (P1 bug, scenekiln-frontend-tests-review.md §"Uncovered user
 * scenarios" #1): drives the real useSessionEvents hook (not isConnectionStale in
 * isolation) through a fake EventSource that behaves like the server's actual /events
 * stream — periodic named "heartbeat" events on an otherwise idle connection. Before
 * the fix this hook only updated lastEventAt in onmessage, so a quiet-but-live session
 * flipped to "stale" after 30s even with heartbeats arriving every 10s; the e2e-style
 * assertions below reproduce exactly that timeline.
 */
const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "http://localhost/" });
globalThis.window = dom.window as unknown as Window & typeof globalThis;
globalThis.document = dom.window.document;
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.Node = dom.window.Node;
globalThis.Element = dom.window.Element;

type Listener = (e?: unknown) => void;

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  private listeners = new Map<string, Set<Listener>>();
  closed = false;
  constructor(public url: string) {
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, cb: Listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(cb);
  }
  dispatch(type: string) {
    for (const cb of this.listeners.get(type) ?? []) cb();
  }
  close() {
    this.closed = true;
  }
}
globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
globalThis.fetch = (async () => ({ json: async () => ({}) })) as unknown as typeof fetch;

const realNow = Date.now;
function setClock(ms: number) {
  Date.now = () => ms;
}

// The hook's staleCheck runs every 5000ms via setInterval — collapse that to a few ms
// of real wall-clock time so the test finishes fast while the interval still fires on
// its own schedule (the mocked Date.now() above is what it actually bases its decision
// on, not the wall-clock delay between ticks).
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = ((cb: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
  realSetInterval(cb, ms === 5000 ? 5 : ms, ...args)) as typeof setInterval;


const { render, cleanup, act } = await import("@testing-library/react");
const React = await import("react");
const { useSessionEvents } = await import("../hooks/useSessionEvents.js");

function Probe({ campaignId }: { campaignId: string }) {
  const { connStatus } = useSessionEvents(campaignId);
  return React.createElement("div", { "data-testid": "status", "data-status": connStatus });
}

async function flushTimers(ms: number) {
  // staleCheck runs every 5000ms via setInterval — advancing real wall-clock time here
  // (not mocked) would make this test slow; instead the production code reads elapsed
  // time off Date.now(), so advancing the mocked clock and waiting one real tick for
  // the already-scheduled interval callback to fire reproduces the same decision.
  setClock(Date.now() + ms);
  await new Promise((resolve) => setTimeout(resolve, 10));
}

test("useSessionEvents stays live through named heartbeat events on an idle connection, and goes stale only when they stop", async () => {
  FakeEventSource.instances = [];
  setClock(1_000_000);
  try {
    const { getByTestId } = render(React.createElement(Probe, { campaignId: "camp-1" }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    const es = FakeEventSource.instances[0];
    assert.ok(es, "hook opened an EventSource");

    es.onopen?.();
    await act(async () => {});
    assert.equal(getByTestId("status").getAttribute("data-status"), "live");

    // Simulate the server's real cadence: a heartbeat every 10s, well under the 30s
    // stale threshold, for 50s straight with zero business events (onmessage never fires).
    for (let elapsed = 0; elapsed < 50_000; elapsed += 10_000) {
      await flushTimers(10_000);
      await act(async () => {
        es.dispatch("heartbeat");
      });
      assert.equal(getByTestId("status").getAttribute("data-status"), "live", `still live at +${elapsed + 10_000}ms of heartbeat-only traffic`);
    }

    // Now the connection goes truly idle (heartbeats stop, e.g. the stream died without
    // onerror firing yet) — after 30s past the LAST real event it must read stale.
    await act(async () => {
      await flushTimers(35_000);
    });
    assert.equal(getByTestId("status").getAttribute("data-status"), "stale", "no heartbeat or message for 35s reads as stale");
  } finally {
    cleanup();
    Date.now = realNow;
  }
});
