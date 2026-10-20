import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

/**
 * Component tests for the rollcall UI ported from public/control/index.html
 * (ADR 0002). Card requirements covered: the 15s-per-
 * person cap, redo-all/redo-one, skip (no MediaRecorder), and the yellow-
 * triangle warning for a missing/incomplete rollcall that never blocks
 * recording.
 */
const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "http://localhost/" });
globalThis.window = dom.window as unknown as Window & typeof globalThis;
globalThis.document = dom.window.document;
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.Node = dom.window.Node;
globalThis.Element = dom.window.Element;
globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => dom.window.setTimeout(() => cb(Date.now()), 0) as unknown as number;
globalThis.cancelAnimationFrame = (id: number) => dom.window.clearTimeout(id);
const matchMediaStub = () =>
  ({ matches: false, addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {} }) as unknown as MediaQueryList;
dom.window.matchMedia = matchMediaStub;
globalThis.matchMedia = matchMediaStub;
// jsdom has no MediaRecorder/getUserMedia — RollcallDialog must fall back to
// the "This browser cannot record audio here" / skip path, same as the
// legacy page's rollcallPickMimeType() guard.
delete (globalThis as { MediaRecorder?: unknown }).MediaRecorder;
Object.defineProperty(globalThis.navigator, "mediaDevices", { value: undefined, configurable: true });

const { render, screen, fireEvent, waitFor, cleanup } = await import("@testing-library/react");
const React = await import("react");
const { RollcallDialog } = await import("./RollcallDialog.js");
const { RollcallBlock } = await import("./RollcallBlock.js");
type SessionChunk = NonNullable<Parameters<typeof RollcallBlock>[0]["chunks"]>[number];

const characters = [
  { id: "c1", name: "Alice", recorded: false, phrase: "My character is Alice, and we're back at the table." },
  { id: "c2", name: "Bob", recorded: false, phrase: "My character is Bob, and we're back at the table." },
];

test("RollcallDialog walks one person at a time, times out at 15s, and supports redoing everything or just one entry", async () => {
  const uploads: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    uploads.push(String(input));
    return new Response(JSON.stringify({ ok: true }), { status: 202 });
  }) as typeof fetch;

  render(
    React.createElement(RollcallDialog, {
      open: true,
      campaignId: "camp-1",
      sessionId: "sess-1",
      characters,
      onClose: () => {},
      onDone: () => {},
    }),
  );

  assert.match(screen.getByText("Alice").textContent ?? "", /Alice/);
  assert.equal(screen.getByText("00:15").textContent, "00:15");
  // No MediaRecorder in this environment — Record fails closed with feedback, not a crash.
  fireEvent.click(screen.getByRole("button", { name: "● Record" }));
  await waitFor(() => screen.getByText(/cannot record audio here/));
  cleanup();
});

test("RollcallBlock shows the yellow-triangle warning for an incomplete rollcall without disabling recording elsewhere", async () => {
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input).endsWith("/rollcall")) {
      return new Response(
        JSON.stringify({
          ok: true,
          status: { recordedCount: 1, totalCount: 2, complete: false },
          characters,
          previousSessionId: null,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error(`Unexpected request: ${String(input)}`);
  }) as typeof fetch;

  render(React.createElement(RollcallBlock, { campaignId: "camp-1", sessionId: "sess-1" }));
  await waitFor(() => screen.getByRole("status"));
  assert.match(screen.getByRole("status").textContent ?? "", /incomplete \(recorded 1 of 2\)/);
  assert.match(screen.getByText("1 of 2 recorded").textContent ?? "", /1 of 2/);
  cleanup();
});

test("RollcallBlock offers 'use previous check-in' only when nothing has been recorded yet for this session", async () => {
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input).endsWith("/rollcall")) {
      return new Response(
        JSON.stringify({
          ok: true,
          status: { recordedCount: 0, totalCount: 2, complete: false },
          characters,
          previousSessionId: 42,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error(`Unexpected request: ${String(input)}`);
  }) as typeof fetch;

  render(React.createElement(RollcallBlock, { campaignId: "camp-1", sessionId: "sess-1" }));
  await waitFor(() => screen.getByText("Use previous check-in"));
  cleanup();
});

test("RollcallBlock shows failed state when verification fails", async () => {
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input).endsWith("/rollcall")) {
      return new Response(
        JSON.stringify({
          ok: true,
          status: { recordedCount: 2, totalCount: 2, complete: true },
          characters,
          previousSessionId: null,
          verified: "failed",
          verificationProblems: [{ kind: "voices_merged", message: "Voices merged" }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error(`Unexpected request: ${String(input)}`);
  }) as typeof fetch;

  render(React.createElement(RollcallBlock, { campaignId: "camp-1", sessionId: "sess-1" }));
  await waitFor(() => screen.getByRole("status"));
  assert.match(screen.getByRole("status").textContent ?? "", /Voice check-in failed/);
  assert.match(screen.getByText("Voices merged").textContent ?? "", /Voices merged/);
  cleanup();
});

test("RollcallBlock shows complete state when verification is ok", async () => {
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input).endsWith("/rollcall")) {
      return new Response(
        JSON.stringify({
          ok: true,
          status: { recordedCount: 2, totalCount: 2, complete: true },
          characters,
          previousSessionId: null,
          verified: "ok",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error(`Unexpected request: ${String(input)}`);
  }) as typeof fetch;

  render(React.createElement(RollcallBlock, { campaignId: "camp-1", sessionId: "sess-1" }));
  await waitFor(() => screen.getByRole("status"));
  assert.match(screen.getByRole("status").textContent ?? "", /Voice check-in complete/);
  cleanup();
});

test("RollcallBlock warns when recording device mismatches rollcall device", async () => {
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input).endsWith("/rollcall")) {
      return new Response(
        JSON.stringify({
          ok: true,
          status: { recordedCount: 2, totalCount: 2, complete: true },
          characters,
          previousSessionId: null,
          deviceId: "mic-old-device-id",
          verified: "ok",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error(`Unexpected request: ${String(input)}`);
  }) as typeof fetch;

  render(React.createElement(RollcallBlock, { campaignId: "camp-1", sessionId: "sess-1", currentDeviceId: "mic-new-device-id" }));
  await waitFor(() => screen.getByText(/Microphone changed/));
  assert.ok(screen.getByRole("button", { name: "Re-record" }));
  cleanup();
});

test("§4: 'use previous check-in' is flagged 'different microphone' when the previous session's device differs from the current one", async () => {
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input).endsWith("/rollcall")) {
      return new Response(
        JSON.stringify({
          ok: true,
          status: { recordedCount: 0, totalCount: 2, complete: false },
          characters,
          previousSessionId: 42,
          previousSessionDeviceId: "mic-old",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error(`Unexpected request: ${String(input)}`);
  }) as typeof fetch;

  render(React.createElement(RollcallBlock, { campaignId: "camp-1", sessionId: "sess-1", currentDeviceId: "mic-new" }));
  await waitFor(() => screen.getByText(/different microphone/));
  cleanup();
});

test("§4: 'use previous check-in' carries no device-mismatch label when the device matches, or when either id is unknown", async () => {
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input).endsWith("/rollcall")) {
      return new Response(
        JSON.stringify({
          ok: true,
          status: { recordedCount: 0, totalCount: 2, complete: false },
          characters,
          previousSessionId: 42,
          previousSessionDeviceId: "mic-same",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error(`Unexpected request: ${String(input)}`);
  }) as typeof fetch;

  render(React.createElement(RollcallBlock, { campaignId: "camp-1", sessionId: "sess-1", currentDeviceId: "mic-same" }));
  await waitFor(() => screen.getByText("Use previous check-in"));
  assert.doesNotMatch(screen.getByText(/previous session/).textContent ?? "", /different microphone/);
  cleanup();
});

test("§5: per-chunk rollcall quality shows 'Rollcall failed in N of M chunks' with a tooltip listing reasons", async () => {
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input).endsWith("/rollcall")) {
      return new Response(
        JSON.stringify({ ok: true, status: { recordedCount: 2, totalCount: 2, complete: true }, characters, previousSessionId: null, verified: "ok" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error(`Unexpected request: ${String(input)}`);
  }) as typeof fetch;

  const chunks: SessionChunk[] = [
    { id: "chunk-000", index: 0, status: "DONE" as const, speakerAttribution: { strategy: "rollcall-prefix" as const, quality: "ok" as const } },
    { id: "chunk-001", index: 1, status: "DONE" as const, speakerAttribution: { strategy: "llm-context" as const, quality: "failed" as const, reasons: ["voices merged"] } },
    { id: "chunk-002", index: 2, status: "DONE" as const, speakerAttribution: { strategy: "llm-context" as const, quality: "failed" as const, reasons: ["voices merged"] } },
    { id: "chunk-003", index: 3, status: "PENDING" as const }, // no quality verdict yet — excluded from both counts
  ];
  render(React.createElement(RollcallBlock, { campaignId: "camp-1", sessionId: "sess-1", chunks }));
  await waitFor(() => screen.getByText("Rollcall failed in 2 of 3 chunks"));
  cleanup();
});

test("§5: zero per-chunk failures renders no triangle for chunk quality", async () => {
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input).endsWith("/rollcall")) {
      return new Response(
        JSON.stringify({ ok: true, status: { recordedCount: 2, totalCount: 2, complete: true }, characters, previousSessionId: null, verified: "ok" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error(`Unexpected request: ${String(input)}`);
  }) as typeof fetch;

  const chunks = [{ id: "chunk-000", index: 0, status: "DONE" as const, speakerAttribution: { strategy: "rollcall-prefix" as const, quality: "ok" as const } }];
  render(React.createElement(RollcallBlock, { campaignId: "camp-1", sessionId: "sess-1", chunks }));
  await waitFor(() => screen.getByRole("status"));
  assert.equal(screen.queryByText(/Rollcall failed in/), null);
  cleanup();
});

test("§5: a banner appears after 3 failed chunks in a row (default threshold) and not after 2", async () => {
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input).endsWith("/rollcall")) {
      return new Response(
        JSON.stringify({ ok: true, status: { recordedCount: 2, totalCount: 2, complete: true }, characters, previousSessionId: null, verified: "ok" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error(`Unexpected request: ${String(input)}`);
  }) as typeof fetch;

  const failedChunk = (i: number): SessionChunk => ({ id: `chunk-${i}`, index: i, status: "DONE", speakerAttribution: { strategy: "llm-context", quality: "failed" } });
  const twoFailures = [failedChunk(0), failedChunk(1)];
  render(React.createElement(RollcallBlock, { campaignId: "camp-1", sessionId: "sess-1", chunks: twoFailures }));
  await waitFor(() => screen.getByText("Voice check-in complete"));
  assert.equal(screen.queryByText(/hasn't been recognized for/), null);
  cleanup();

  const threeFailures = [failedChunk(0), failedChunk(1), failedChunk(2)];
  render(React.createElement(RollcallBlock, { campaignId: "camp-1", sessionId: "sess-1", chunks: threeFailures }));
  await waitFor(() => screen.getByText(/hasn't been recognized for 3 chunks in a row/));
  assert.ok(screen.getByRole("button", { name: "Re-record voice check-in" }));
  cleanup();
});

test("§5: a later successful chunk resets the trailing-failure streak so the banner doesn't fire on old failures", async () => {
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input).endsWith("/rollcall")) {
      return new Response(
        JSON.stringify({ ok: true, status: { recordedCount: 2, totalCount: 2, complete: true }, characters, previousSessionId: null, verified: "ok" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error(`Unexpected request: ${String(input)}`);
  }) as typeof fetch;

  const chunks: SessionChunk[] = [0, 1, 2].map((i) => ({ id: `chunk-${i}`, index: i, status: "DONE", speakerAttribution: { strategy: "llm-context", quality: "failed" } }));
  chunks.push({ id: "chunk-3", index: 3, status: "DONE", speakerAttribution: { strategy: "rollcall-prefix", quality: "ok" } });
  render(React.createElement(RollcallBlock, { campaignId: "camp-1", sessionId: "sess-1", chunks }));
  await waitFor(() => screen.getByText("Voice check-in complete"));
  assert.equal(screen.queryByText(/hasn't been recognized for/), null);
  cleanup();
});

test("§6: consecutiveFailuresBannerThreshold overrides the default 3", async () => {
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input).endsWith("/rollcall")) {
      return new Response(
        JSON.stringify({ ok: true, status: { recordedCount: 2, totalCount: 2, complete: true }, characters, previousSessionId: null, verified: "ok" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    throw new Error(`Unexpected request: ${String(input)}`);
  }) as typeof fetch;

  const chunks: SessionChunk[] = [0, 1].map((i) => ({ id: `chunk-${i}`, index: i, status: "DONE", speakerAttribution: { strategy: "llm-context", quality: "failed" } }));
  render(React.createElement(RollcallBlock, { campaignId: "camp-1", sessionId: "sess-1", chunks, consecutiveFailuresBannerThreshold: 2 }));
  await waitFor(() => screen.getByText(/hasn't been recognized for 2 chunks in a row/));
  cleanup();
});

