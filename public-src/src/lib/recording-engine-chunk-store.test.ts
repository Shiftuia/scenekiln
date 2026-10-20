import { test } from "node:test";
import assert from "node:assert/strict";
import { RecordingEngine, type UploadItem } from "./recording-engine.js";
import type { ChunkStore, StoredChunk } from "./chunk-store.js";
import type { SessionStateSnapshot } from "./types.js";

/** In-memory stand-in for IndexedDbChunkStore — the real IndexedDB API isn't available under node:test. */
class FakeChunkStore implements ChunkStore {
  items = new Map<string, StoredChunk>();
  capBytes = Infinity;

  async save(item: StoredChunk): Promise<boolean> {
    const currentBytes = [...this.items.values()].reduce((sum, c) => sum + c.blob.size, 0);
    if (currentBytes + item.blob.size > this.capBytes) return false;
    this.items.set(item.localId, item);
    return true;
  }
  async remove(localId: string): Promise<void> {
    this.items.delete(localId);
  }
  async list(): Promise<StoredChunk[]> {
    return [...this.items.values()];
  }
  async clearForSession(sessionId: string): Promise<void> {
    for (const [id, item] of this.items) if (item.sessionId === sessionId) this.items.delete(id);
  }
}

function makeEngine(store: ChunkStore) {
  const changes: unknown[] = [];
  const engine = new RecordingEngine(
    {
      onChange: (s) => changes.push(s),
      onServerState: () => {},
      getLatestState: () => null,
    },
    store,
  );
  return { engine, changes };
}

/** Reach into RecordingEngine's private fields/methods — we're testing the chunk-store queue contract, not simulating a full MediaRecorder session. */
function asInternal(engine: RecordingEngine) {
  return engine as unknown as {
    recordingSession: { campaignId: string; sessionId: string } | null;
    uploadChunkBlob(blob: Blob): void;
    pendingUploads: UploadItem[];
    processUploadQueue(): Promise<void>;
    retryOne(item: UploadItem): void;
    mediaRecorder: MediaRecorder | null;
    isPaused: boolean;
    pausedIndicatorTimer?: ReturnType<typeof setInterval> | null;
  };
}

test("retry re-armed during another upload drains without a new cut", async () => {
  const store = new FakeChunkStore();
  const { engine } = makeEngine(store);
  const internal = asInternal(engine);
  await Promise.resolve();
  const chunk = (localId: string): UploadItem => ({
    localId, blob: new Blob([localId]), contentType: "audio/webm", campaignId: "camp-1", sessionId: "sess-1", status: "pending", attempts: 0,
  });
  const first = chunk("first");
  const second = chunk("second");
  first.attempts = 3;
  internal.pendingUploads = [first, second];
  let releaseSecond!: () => void;
  let secondStarted!: () => void;
  const secondPending = new Promise<void>((resolve) => { secondStarted = resolve; });
  const originalFetch = globalThis.fetch;
  const uploads: string[] = [];
  globalThis.fetch = (async (_url, init) => {
    const id = (init?.headers as Record<string, string>)["X-Chunk-Local-Id"];
    uploads.push(id);
    if (id === "first" && uploads.length === 1) return { ok: false, status: 500, json: async () => ({ error: "try again" }) };
    if (id === "second") {
      secondStarted();
      await new Promise<void>((resolve) => { releaseSecond = resolve; });
    }
    return { ok: true, json: async () => ({ ok: true }) };
  }) as typeof fetch;
  try {
    const draining = internal.processUploadQueue();
    await secondPending;
    assert.equal(first.status, "failed");
    internal.retryOne(first);
    releaseSecond();
    await draining;
    assert.deepEqual(uploads, ["first", "second", "first"]);
    assert.equal(internal.pendingUploads.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("cut while paused does not stop the session", async () => {
  const { engine } = makeEngine(new FakeChunkStore());
  const internal = asInternal(engine);
  internal.recordingSession = { campaignId: "camp-1", sessionId: "sess-1" };
  internal.isPaused = true;
  const recorder = {
    state: "paused",
    mimeType: "audio/webm",
    onstop: null as (() => void) | null,
    stop: () => { recorder.state = "inactive"; recorder.onstop?.(); },
  };
  internal.mediaRecorder = recorder as unknown as MediaRecorder;
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (url) => {
    calls.push(String(url));
    return { ok: true, json: async () => ({ ok: true }) };
  }) as typeof fetch;
  try {
    await engine.cutChunkNow();
    assert.equal(calls.some((url) => url.endsWith("/session/stop")), false);
    assert.equal(internal.isPaused, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("recording start surfaces readiness 409 reasons", async () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const originalRecorder = Object.getOwnPropertyDescriptor(globalThis, "MediaRecorder");
  const track = { getSettings: () => ({}), stop: () => {} };
  const stream = { getAudioTracks: () => [track], getTracks: () => [track] } as unknown as MediaStream;
  class FakeRecorder {
    static isTypeSupported() { return false; }
    state = "inactive";
    mimeType = "audio/webm";
    onstop: (() => void) | null = null;
    start() { this.state = "recording"; }
    stop() { this.state = "inactive"; this.onstop?.(); }
  }
  Object.defineProperty(globalThis, "window", { configurable: true, value: { MediaRecorder: FakeRecorder } });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { mediaDevices: { getUserMedia: async () => stream } } });
  Object.defineProperty(globalThis, "MediaRecorder", { configurable: true, value: FakeRecorder });
  globalThis.fetch = (async (url) => String(url).startsWith("/api/state")
    ? { ok: true, json: async () => ({ campaignId: "camp-1", sessionId: "sess-1", recording: false, chunkDurationSeconds: 600 }) }
    : { ok: false, status: 409, json: async () => ({ ok: false, reasons: [{ code: "MISSING_CAST" }] }) }) as typeof fetch;
  try {
    const engine = new RecordingEngine({
      onChange: () => {}, onServerState: () => {},
      getLatestState: () => ({ campaignId: "camp-1" }) as SessionStateSnapshot,
    }, new FakeChunkStore());
    await engine.selectAndRecord(async () => ({ ok: true }), "sess-1");
    assert.match(engine.getState().feedback, /MISSING_CAST/);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [name, descriptor] of [["window", originalWindow], ["navigator", originalNavigator], ["MediaRecorder", originalRecorder]] as const) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});

test("a cut chunk is persisted to the chunk store before upload and removed once the server confirms it", async () => {
  const store = new FakeChunkStore();
  const { engine } = makeEngine(store);
  const internal = asInternal(engine);
  await new Promise((resolve) => setTimeout(resolve, 0));
  internal.recordingSession = { campaignId: "camp-1", sessionId: "sess-1" };

  const originalFetch = globalThis.fetch;
  let resolveFetch: (() => void) | null = null;
  globalThis.fetch = (async () => {
    await new Promise<void>((resolve) => {
      resolveFetch = resolve;
    });
    return { ok: true, json: async () => ({ ok: true }) };
  }) as unknown as typeof fetch;
  try {
    internal.uploadChunkBlob(new Blob(["audio-bytes"], { type: "audio/webm" }));
    // save() is async (fire-and-forget in uploadChunkBlob); let its microtask land before asserting.
    // The mocked fetch is parked on resolveFetch until we release it below, so the upload
    // cannot complete out from under this assertion.
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(store.items.size, 1, "chunk must be written to the store synchronously with the upload attempt");

    // Let the fetch-based upload queue drain.
    resolveFetch!();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(store.items.size, 0, "chunk must be removed from the store once the server confirms the upload");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a chunk left behind by a reload (still in the store) is re-queued and re-uploaded on construction", async () => {
  const store = new FakeChunkStore();
  await store.save({
    localId: "local-orphan-1",
    campaignId: "camp-1",
    sessionId: "sess-1",
    blob: new Blob(["leftover"], { type: "audio/webm" }),
    contentType: "audio/webm",
    savedAt: Date.now() - 60_000,
  });

  const originalFetch = globalThis.fetch;
  let uploadedLocalId: string | null = null;
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const headers = (init as RequestInit).headers as Record<string, string>;
    uploadedLocalId = headers["X-Chunk-Local-Id"];
    return { ok: true, json: async () => ({ ok: true }) };
  }) as unknown as typeof fetch;
  try {
    const { engine } = makeEngine(store);
    // resumeStoredUploads() runs fire-and-forget from the constructor.
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(uploadedLocalId, "local-orphan-1", "the orphaned chunk must be resubmitted with its original localId, so server-side X-Chunk-Local-Id dedup applies");
    assert.equal(store.items.size, 0);
    assert.equal(engine.getState().feedback.includes("1"), true, "feedback must tell the user how many chunks are being resumed");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("clearStoredChunksForSession only drops chunks belonging to that session", async () => {
  const store = new FakeChunkStore();
  const { engine } = makeEngine(store);
  const internal = asInternal(engine);
  // Let the constructor's resumeStoredUploads() settle against the (empty) store before seeding state directly.
  await new Promise((resolve) => setTimeout(resolve, 0));

  await store.save({ localId: "a", campaignId: "c1", sessionId: "sess-1", blob: new Blob(["x"]), contentType: "audio/webm", savedAt: 0 });
  await store.save({ localId: "b", campaignId: "c1", sessionId: "sess-2", blob: new Blob(["y"]), contentType: "audio/webm", savedAt: 0 });
  internal.pendingUploads = [
    { localId: "a", blob: new Blob(["x"]), contentType: "audio/webm", campaignId: "c1", sessionId: "sess-1", status: "failed", attempts: 1 },
    { localId: "b", blob: new Blob(["y"]), contentType: "audio/webm", campaignId: "c1", sessionId: "sess-2", status: "failed", attempts: 1 },
  ];

  engine.clearStoredChunksForSession("sess-1");
  await Promise.resolve();
  await Promise.resolve();

  assert.deepEqual([...store.items.keys()], ["b"], "only the deleted session's stored chunk should be removed");
  assert.deepEqual(internal.pendingUploads.map((p) => p.localId), ["b"], "only the deleted session's in-memory queue entry should be removed");
});

test("a chunk is dropped (not saved offline) once the store's byte cap would be exceeded, and the user is warned", async () => {
  const store = new FakeChunkStore();
  store.capBytes = 10;
  const { engine } = makeEngine(store);
  const internal = asInternal(engine);
  internal.recordingSession = { campaignId: "camp-1", sessionId: "sess-1" };

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Promise(() => {})) as unknown as typeof fetch; // never resolves — isolate the save-side assertion
  try {
    internal.uploadChunkBlob(new Blob(["this is more than ten bytes"], { type: "audio/webm" }));
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(store.items.size, 0, "an over-cap chunk must not be written to the store");
    assert.match(engine.getState().feedback, /storage is full/i);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("PIPE-08: installPageHideHandler does not send /session/stop beacon on pagehide", () => {
  const store = new FakeChunkStore();
  const { engine } = makeEngine(store);
  const internal = asInternal(engine);
  internal.recordingSession = { campaignId: "camp-1", sessionId: "sess-1" };
  internal.mediaRecorder = {} as unknown as MediaRecorder;

  const beaconCalls: string[] = [];
  const listeners: Record<string, () => void> = {};
  const originalWindow = (globalThis as unknown as { window?: unknown }).window;
  (globalThis as unknown as { window: unknown }).window = {
    addEventListener: (event: string, handler: () => void) => { listeners[event] = handler; },
    removeEventListener: (event: string) => { delete listeners[event]; },
  };
  const originalNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    value: { sendBeacon: (url: string) => { beaconCalls.push(url); return true; } },
    configurable: true,
    writable: true,
  });

  try {
    const uninstall = engine.installPageHideHandler();
    listeners["pagehide"]?.();
    assert.equal(beaconCalls.some((url) => url.includes("/session/stop")), false, "pagehide must not stop session");
    uninstall();
  } finally {
    (globalThis as unknown as { window: unknown }).window = originalWindow;
    if (originalNavigatorDesc) {
      Object.defineProperty(globalThis, "navigator", originalNavigatorDesc);
    }
  }
});

test("PIPE-01: chunk 2 is held in queue while chunk 1 is in retry backoff, preserving chronological upload order", async () => {
  const store = new FakeChunkStore();
  const { engine } = makeEngine(store);
  const internal = asInternal(engine);
  await Promise.resolve();

  const chunk = (localId: string): UploadItem => ({
    localId,
    blob: new Blob([localId]),
    contentType: "audio/webm",
    campaignId: "camp-1",
    sessionId: "sess-1",
    status: "pending",
    attempts: 0,
  });

  const first = chunk("first");
  const second = chunk("second");
  internal.pendingUploads = [first, second];

  const originalFetch = globalThis.fetch;
  const uploads: string[] = [];

  globalThis.fetch = (async (_url, init) => {
    const id = (init?.headers as Record<string, string>)["X-Chunk-Local-Id"];
    uploads.push(id);
    if (id === "first" && uploads.filter((x) => x === "first").length === 1) {
      return { ok: false, status: 500, json: async () => ({ error: "network error" }) };
    }
    return { ok: true, json: async () => ({ ok: true }) };
  }) as typeof fetch;

  try {
    // Process queue with first and second pending.
    // First fails attempt 1, backoff is scheduled.
    await internal.processUploadQueue();

    // While first is in backoff, second MUST NOT have been uploaded!
    assert.deepEqual(uploads, ["first"], "second chunk must be held while first is in backoff");
    assert.equal(first.status, "failed");
    assert.ok(first.nextRetryAt !== undefined, "first chunk must have nextRetryAt set");
    assert.equal(second.status, "pending");

    // Re-arm first chunk and drain queue
    first.status = "pending";
    first.nextRetryAt = undefined;
    await internal.processUploadQueue();
    assert.deepEqual(uploads, ["first", "first", "second"], "uploads must preserve chronological order");
    assert.equal(internal.pendingUploads.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("FE-01: pauseRecordingClick fails when server returns HTTP 401 without ok:false", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  const store = new FakeChunkStore();
  const { engine } = makeEngine(store);
  const internal = asInternal(engine);
  internal.recordingSession = { campaignId: "c1", sessionId: "s1" };
  internal.mediaRecorder = { state: "recording", pause: () => {} } as unknown as MediaRecorder;

  try {
    await engine.pauseRecordingClick();
    assert.match(engine.getState().feedback, /Could not pause: /);
    assert.doesNotMatch(engine.getState().feedback, /Paused\. No audio is being captured/);
  } finally {
    if (internal.pausedIndicatorTimer) clearInterval(internal.pausedIndicatorTimer);
    globalThis.fetch = originalFetch;
  }
});

test("FE-02: shouldReconcile returns false when serverState campaignId does not match recordingSession", () => {
  const store = new FakeChunkStore();
  const { engine } = makeEngine(store);
  const internal = asInternal(engine);
  internal.recordingSession = { campaignId: "c1", sessionId: "s1" };
  internal.mediaRecorder = { state: "recording" } as unknown as MediaRecorder;

  const otherCampaignState: SessionStateSnapshot = {
    campaignId: "c2",
    sessionId: "s2",
    recording: false,
    status: "READY",
    currentChunkElapsedSeconds: 0,
    chunkDurationSeconds: 15,
    imageGenStatus: "IDLE",
    chunks: [],
    logs: [],
    errors: [],
  };

  assert.equal(engine.shouldReconcile(otherCampaignState), false, "shouldReconcile must return false when campaignId mismatches");
});

test("FE-10: processUploadQueue does not retry non-retryable 4xx client errors (400, 401, 403, 413)", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    return new Response(JSON.stringify({ error: "Payload too large" }), {
      status: 413,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  const store = new FakeChunkStore();
  const { engine } = makeEngine(store);
  const internal = asInternal(engine);
  internal.recordingSession = { campaignId: "c1", sessionId: "s1" };
  const chunk: UploadItem = {
    localId: "c-413",
    blob: new Blob(["audio"]),
    contentType: "audio/webm",
    campaignId: "c1",
    sessionId: "s1",
    status: "pending",
    attempts: 0,
  };
  internal.pendingUploads.push(chunk);

  try {
    await internal.processUploadQueue();
    assert.equal(chunk.status, "failed");
    assert.equal(chunk.nextRetryAt, undefined, "nextRetryAt must not be scheduled for 413");
    assert.match(engine.getState().feedback, /cannot be retried automatically/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});



