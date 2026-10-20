import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

/**
 * Audit INT-05 (task T10): two EventSources per browser tab for the same
 * campaign — useSessionEvents (in RecordingSessionContext) and
 * useVisualReadiness (in SessionTab) each opened their own. HTTP/1.1 allows
 * only 6 connections per origin, so on self-host over http three tabs starve
 * every other request. This drives the real SessionTab through
 * RecordingSessionProvider and counts EventSource constructions, and checks
 * the shared stream still refreshes readiness when "visual-state" arrives.
 */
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

// RecordingEngine's default ChunkStore talks to IndexedDB, which jsdom has no
// implementation of; a no-op stand-in is enough — this test counts EventSources.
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
    set oncomplete(v: () => void) {
      queueMicrotask(v);
    },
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
  onopen: (() => void) | null = null;
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  private listeners = new Map<string, Set<(e?: unknown) => void>>();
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
let readinessCalls = 0;

function mockFetch() {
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
        sessionId: null,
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
    if (url.endsWith("/sessions")) return json([]);
    if (url.includes("/readiness")) {
      readinessCalls += 1;
      const ready = readinessCalls > 1;
      return json({ ready, readyCount: ready ? 1 : 0, total: 1, reasons: [], characters: [], failedNames: [] });
    }
    if (url.includes("/api/settings")) return json({ analystModel: "m", promptWriterModel: "m", openrouterModel: "m", transcriptionModel: "m", imageModel: "m", testMode: false, audioChunkDurationSeconds: 600, rollcallConsecutiveFailuresBanner: 3 });
    if (url.includes("/style-presets")) return json([]);
    throw new Error(`Unexpected request in SessionTab EventSource test: ${url}`);
  }) as typeof fetch;
}

test("INT-05: a tab opens one EventSource for the campaign, and the shared stream still refreshes visual readiness", async (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
  });
  FakeEventSource.instances = [];
  readinessCalls = 0;
  mockFetch();

  render(
    React.createElement(
      MemoryRouter,
      { initialEntries: ["/session"] },
      React.createElement(RecordingSessionProvider, null, React.createElement(SessionTab)),
    ),
  );

  await waitFor(() => screen.getByText(/0\/1 character appearances ready/));
  assert.equal(
    FakeEventSource.instances.length,
    1,
    `one EventSource per campaign per tab, got ${FakeEventSource.instances.length}: ${FakeEventSource.instances.map((e) => e.url).join(", ")}`,
  );

  // The single stream is the readiness feed too: a "visual-state" event must
  // re-fetch readiness, not just the session state.
  const callsBefore = readinessCalls;
  await waitFor(() => {
    FakeEventSource.instances[0].dispatch("visual-state", { campaignId: CAMPAIGN_ID });
    if (readinessCalls > callsBefore) return;
    throw new Error("readiness not refreshed");
  });
  await waitFor(() => screen.queryByText(/character appearances ready/) === null);
  assert.ok(readinessCalls > callsBefore, "the shared stream's visual-state event refreshed readiness");
});