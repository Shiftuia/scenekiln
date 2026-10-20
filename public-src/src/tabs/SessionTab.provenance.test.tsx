import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "http://localhost/" });
globalThis.window = dom.window as unknown as Window & typeof globalThis;
globalThis.document = dom.window.document;
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.Node = dom.window.Node;
globalThis.Element = dom.window.Element;
globalThis.localStorage = dom.window.localStorage;
const raf = (cb: FrameRequestCallback) => dom.window.setTimeout(() => cb(Date.now()), 0) as unknown as number;
const caf = (id: number) => dom.window.clearTimeout(id);
globalThis.requestAnimationFrame = raf;
dom.window.requestAnimationFrame = raf;
globalThis.cancelAnimationFrame = caf;
const matchMediaStub = () =>
  ({ matches: false, addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {} }) as unknown as MediaQueryList;
dom.window.matchMedia = matchMediaStub;
globalThis.matchMedia = matchMediaStub;

const fakeIdbDb = {
  objectStoreNames: { contains: () => true },
  transaction: () => ({
    objectStore: () => ({
      getAll: () => {
        const req: { onsuccess: (() => void) | null; result: unknown[] } = { onsuccess: null, result: [] };
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
      put: () => {},
      delete: () => {},
    }),
    set oncomplete(v: () => void) { queueMicrotask(v); },
    onerror: null,
    onabort: null,
  }),
};
Object.defineProperty(globalThis, "indexedDB", {
  value: {
    open: () => {
      const req: { onupgradeneeded: (() => void) | null; onsuccess: (() => void) | null; onerror: (() => void) | null; result: unknown } = {
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        result: fakeIdbDb,
      };
      queueMicrotask(() => req.onsuccess?.());
      return req;
    },
  },
  configurable: true,
});

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  listeners = new Map<string, Set<(e?: unknown) => void>>();
  onmessage: ((e: MessageEvent) => void) | null = null;
  closed = false;
  constructor(public url: string) {
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, cb: (e?: unknown) => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(cb);
  }
  removeEventListener(type: string, cb: (e?: unknown) => void) {
    this.listeners.get(type)?.delete(cb);
  }
  dispatch(type: string, data?: unknown) {
    const event = data === undefined ? undefined : ({ data: JSON.stringify(data) } as unknown as MessageEvent);
    for (const cb of this.listeners.get(type) ?? []) cb(event);
    if (type === "message" && this.onmessage) this.onmessage(event as MessageEvent);
  }
  close() {
    this.closed = true;
  }
}
globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;

const { render, screen, waitFor, cleanup } = await import("@testing-library/react");
const React = await import("react");
const { MemoryRouter } = await import("react-router-dom");
const { RecordingSessionProvider } = await import("../context/RecordingSessionContext.js");
const SessionTab = (await import("./SessionTab.js")).default;

const CAMPAIGN_ID = "camp-1";

test("FE-03: deep link into /session?campaign=...&session=...&chunk=... opens SessionInspector for the past session", async (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
  });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

    if (url.includes("/api/campaigns") && !url.includes("/sessions") && !url.includes("/readiness") && init?.method !== "POST" && !url.match(/\/api\/campaigns\/[^/]+$/)) {
      return json([{ id: CAMPAIGN_ID, name: "Test Campaign", characterCount: 0, createdAt: "2026-09-01T00:00:00Z", updatedAt: "2026-09-01T00:00:00Z" }]);
    }
    if (url.match(/\/api\/campaigns\/[^/]+$/)) {
      return json({ id: CAMPAIGN_ID, name: "Test Campaign", createdAt: "2026-09-01T00:00:00Z", updatedAt: "2026-09-01T00:00:00Z", language: "en", characters: [] });
    }
    if (url.includes("/api/state")) {
      return json({
        sessionId: "s-active",
        campaignId: CAMPAIGN_ID,
        status: "IDLE",
        recording: false,
        currentChunkElapsedSeconds: 0,
        chunkDurationSeconds: 600,
        imageGenStatus: "IDLE",
        errors: [],
        logs: [],
        chunks: [],
      });
    }
    if (url.endsWith("/sessions")) {
      return json([
        { id: "s-active", name: "Session Active", sequenceNumber: 2, status: "READY", createdAt: "2026-09-02T00:00:00Z", updatedAt: "2026-09-02T00:00:00Z" },
        { id: "s-past", name: "Past Session 1", sequenceNumber: 1, status: "ENDED", createdAt: "2026-09-01T00:00:00Z", updatedAt: "2026-09-01T00:00:00Z" },
      ]);
    }
    if (url.includes("/sessions/s-past/chunks/chunk-3")) {
      return json({ id: "chunk-3", text: "Transcript of chunk 3" });
    }
    if (url.includes("/sessions/s-past/chunks")) {
      return json({ chunks: [{ id: "chunk-3", chunkId: "chunk-3", status: "DONE" }] });
    }
    if (url.includes("/readiness")) {
      return json({ ready: true, readyCount: 1, total: 1, reasons: [], characters: [], failedNames: [] });
    }
    if (url.includes("/api/settings")) {
      return json({ analystModel: "m", promptWriterModel: "m", openrouterModel: "m", transcriptionModel: "m", imageModel: "m", testMode: false, audioChunkDurationSeconds: 600, rollcallConsecutiveFailuresBanner: 3 });
    }
    if (url.includes("/style-presets")) return json([]);
    throw new Error(`Unexpected request in SessionTab test: ${url}`);
  }) as typeof fetch;

  try {
    render(
      React.createElement(
        MemoryRouter,
        { initialEntries: [`/session?campaign=${CAMPAIGN_ID}&session=s-past&chunk=chunk-3`] },
        React.createElement(RecordingSessionProvider, null, React.createElement(SessionTab)),
      ),
    );

    // Should open SessionInspector displaying "Viewing Past Session 1"
    await waitFor(() => {
      const heading = screen.queryByText(/Viewing Past Session 1/);
      assert.ok(heading, "SessionInspector must open for past session referenced in deep link");
    }, { timeout: 3000 });
  } finally {
    globalThis.fetch = originalFetch;
  }
});
