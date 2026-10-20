import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

/**
 * Integration test for §4 / gap 1: the mic-change
 * warning must reach the screen through the real SessionTab -> RecordingEngine
 * wiring, not just by handing RollcallBlock a currentDeviceId prop by hand
 * (RollcallDialog.test.tsx's component-level tests do that and would pass
 * even if SessionTab never forwarded engineState.currentDeviceId at all —
 * which is exactly the bug this task fixes, see SessionTab.tsx's
 * <RollcallBlock currentDeviceId={engineState.currentDeviceId} .../>).
 *
 * Drives a real getUserMedia() through RecordingEngine via the Record button,
 * fakes just enough of the browser platform (MediaRecorder, mediaDevices,
 * EventSource, indexedDB) for that path to run under jsdom + node:test.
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
dom.window.cancelAnimationFrame = caf;
const matchMediaStub = () =>
  ({ matches: false, addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {} }) as unknown as MediaQueryList;
dom.window.matchMedia = matchMediaStub;
globalThis.matchMedia = matchMediaStub;

// jsdom ships no IndexedDB — RecordingEngine's default ChunkStore would throw
// on construction. A minimal no-op stand-in is enough: this test exercises
// the device-id path, not offline chunk persistence (covered separately in
// recording-engine-chunk-store.test.ts).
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
      const req: { onupgradeneeded: (() => void) | null; onsuccess: (() => void) | null; onerror: (() => void) | null; result: typeof fakeIdbDb } = {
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

// jsdom ships no EventSource either — useSessionEvents opens one per
// campaign. A fake that never fires is fine: this test drives state purely
// through the initial GET /api/state response and direct engine actions.
class FakeEventSource {
  onopen: (() => void) | null = null;
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  addEventListener() {}
  close() {}
}
globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;

// Fake MediaRecorder/getUserMedia platform, same shape RollcallDialog.test.tsx
// relies on being ABSENT — here we want it present so RecordingEngine takes
// the real recording path instead of the "cannot record audio here" fallback.
class FakeMediaStreamTrack {
  kind = "audio";
  onended: (() => void) | null = null;
  onmute: (() => void) | null = null;
  constructor(private deviceId: string) {}
  getSettings() {
    return { deviceId: this.deviceId };
  }
  stop() {}
}
class FakeMediaStream {
  private tracks: FakeMediaStreamTrack[];
  constructor(deviceId: string) {
    this.tracks = [new FakeMediaStreamTrack(deviceId)];
  }
  getAudioTracks() {
    return this.tracks;
  }
  getTracks() {
    return this.tracks;
  }
}
class FakeMediaRecorder {
  state = "recording";
  mimeType = "audio/webm";
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onerror: (() => void) | null = null;
  onstop: (() => void) | null = null;
  constructor(_stream: unknown, _opts?: unknown) {}
  static isTypeSupported() {
    return true;
  }
  start() {}
  stop() {
    this.state = "inactive";
    this.onstop?.();
  }
  pause() {
    this.state = "paused";
  }
  resume() {
    this.state = "recording";
  }
}
globalThis.MediaRecorder = FakeMediaRecorder as unknown as typeof MediaRecorder;
dom.window.MediaRecorder = FakeMediaRecorder as unknown as typeof MediaRecorder;
const FAKE_MIC_DEVICE_ID = "fake-mic-device-42";
Object.defineProperty(globalThis.navigator, "mediaDevices", {
  value: { getUserMedia: async () => new FakeMediaStream(FAKE_MIC_DEVICE_ID) },
  configurable: true,
});

const { render, screen, fireEvent, waitFor, cleanup } = await import("@testing-library/react");
const React = await import("react");
const { MemoryRouter } = await import("react-router-dom");
const { RecordingSessionProvider, useRecordingSession } = await import("../context/RecordingSessionContext.js");
const SessionTab = (await import("./SessionTab.js")).default;

// Grabs the live RecordingEngine instance so the test can stop it afterwards
// and clear its heartbeat/UI-tick timers — otherwise they keep the process
// alive past the end of the test run.
let capturedEngine: { stopBrowserRecording: () => Promise<void> } | null = null;
function EngineCapture() {
  const { engine } = useRecordingSession();
  capturedEngine = engine;
  return null;
}

const CAMPAIGN_ID = "camp-1";
const SESSION_ID = "sess-1";
const STORED_ROLLCALL_DEVICE_ID = "stored-mic-device-id";

function mockFetchForActiveSessionWithRollcallDevice() {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

    if (url.includes("/api/campaigns") && !url.includes("/sessions") && !url.includes("/readiness") && init?.method !== "POST" && !url.match(/\/api\/campaigns\/[^/]+$/)) {
      return json([{ id: CAMPAIGN_ID, name: "Test Campaign", characterCount: 1, createdAt: "2026-09-01T00:00:00Z", updatedAt: "2026-09-01T00:00:00Z" }]);
    }
    if (url.match(/\/api\/campaigns\/[^/]+$/)) {
      return json({
        id: CAMPAIGN_ID,
        name: "Test Campaign",
        createdAt: "2026-09-01T00:00:00Z",
        updatedAt: "2026-09-01T00:00:00Z",
        language: "en",
        characters: [],
      });
    }
    if (url.includes("/api/state")) {
      return json({
        sessionId: SESSION_ID,
        campaignId: CAMPAIGN_ID,
        status: "RECORDING",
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
    if (url.includes("/readiness")) return json({ ready: true, readyCount: 1, total: 1, reasons: [], characters: [] });
    if (url.includes("/api/settings")) return json({ analystModel: "m", promptWriterModel: "m", openrouterModel: "m", transcriptionModel: "m", imageModel: "m", testMode: false, audioChunkDurationSeconds: 600, rollcallConsecutiveFailuresBanner: 3 });
    if (url.includes("/style-presets")) return json([]);
    if (url.endsWith("/rollcall")) {
      return json({
        ok: true,
        status: { recordedCount: 2, totalCount: 2, complete: true },
        characters: [],
        previousSessionId: null,
        verified: "ok",
        deviceId: STORED_ROLLCALL_DEVICE_ID,
      });
    }
    if (url.includes("/recording/start")) return json({ ok: true });
    if (url.includes("/recording/heartbeat")) return json({ ok: true });
    throw new Error(`Unexpected request in SessionTab integration test: ${url}`);
  }) as typeof fetch;
}

test("§4 / gap 1: starting a real recording through SessionTab's Record button surfaces the mic-change warning via RollcallBlock, proving SessionTab actually forwards engineState.currentDeviceId (not just the component accepting the prop)", async (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
  });
  mockFetchForActiveSessionWithRollcallDevice();

  render(
    React.createElement(
      MemoryRouter,
      { initialEntries: ["/session"] },
      React.createElement(RecordingSessionProvider, null, React.createElement(EngineCapture), React.createElement(SessionTab)),
    ),
  );

  // Before recording starts, RollcallBlock has no currentDeviceId yet — no mismatch warning.
  await waitFor(() => screen.getByText("Voice check-in complete"));
  assert.equal(screen.queryByText(/Microphone changed/), null, "no mismatch warning before the mic is opened");

  // Drive the real Record button, which goes through engine.selectAndRecord ->
  // getUserMedia (fake, returns FAKE_MIC_DEVICE_ID) -> engineState.currentDeviceId.
  const recordBtn = await waitFor(() => screen.getByRole("button", { name: /Record/i }));
  fireEvent.click(recordBtn);

  // The stored rollcall device (STORED_ROLLCALL_DEVICE_ID) differs from the
  // live mic's FAKE_MIC_DEVICE_ID — SessionTab must have actually passed the
  // live id down for RollcallBlock's mismatch logic to catch it.
  await waitFor(() => screen.getByText(/Microphone changed/));
  assert.ok(screen.getByRole("button", { name: "Re-record" }));

  await capturedEngine?.stopBrowserRecording();
});
