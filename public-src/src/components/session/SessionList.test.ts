import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "http://localhost/" });
globalThis.window = dom.window as unknown as Window & typeof globalThis;
globalThis.document = dom.window.document;
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.Node = dom.window.Node;
globalThis.Element = dom.window.Element;
const raf = (cb: FrameRequestCallback) => dom.window.setTimeout(() => cb(Date.now()), 0) as unknown as number;
const caf = (id: number) => dom.window.clearTimeout(id);
globalThis.requestAnimationFrame = raf;
dom.window.requestAnimationFrame = raf;
globalThis.cancelAnimationFrame = caf;
dom.window.cancelAnimationFrame = caf;

const { render, screen, fireEvent, cleanup } = await import("@testing-library/react");
const React = await import("react");
const { SessionList } = await import("./SessionList.js");
import type { SessionSummary } from "../../lib/types.js";

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "session-1",
    campaignId: "campaign-1",
    name: "Chapter 1",
    sequenceNumber: 1,
    createdAt: "2026-09-30T10:00:00.000Z",
    updatedAt: "2026-09-30T11:00:00.000Z",
    recordingStartedAt: "2026-09-30T10:00:00.000Z",
    recordedSeconds: 3600,
    chunkCount: 5,
    doneCount: 5,
    failedCount: 0,
    hasImage: false,
    recapEligible: true,
    ...overrides,
  };
}

test("Recap button is disabled with explanatory title when session is ineligible", (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
  });

  const ineligibleSession = makeSession({
    recapEligible: false,
    recapIneligibleReason: "Session needs at least 2 scene images with captions.",
  });

  render(React.createElement(SessionList, {
    sessions: [ineligibleSession],
    activeSessionId: undefined,
    campaignId: "campaign-1",
    recordingBusy: false,
    onContinue: () => {},
    onInspect: () => {},
    onRecap: () => {},
    onDelete: () => {},
    onRenamed: () => {},
  }));

  const button = screen.getByRole("button", { name: "Play recap for Chapter 1" });
  assert.equal(button.hasAttribute("disabled"), true, "Recap button must be disabled when ineligible");
  assert.equal(button.getAttribute("title"), "Session needs at least 2 scene images with captions.");
});

test("Recap button shows default fallback reason when reason is unspecified", (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
  });

  const session = makeSession({ recapEligible: false, recapIneligibleReason: undefined });

  render(React.createElement(SessionList, {
    sessions: [session],
    activeSessionId: undefined,
    campaignId: "campaign-1",
    recordingBusy: false,
    onContinue: () => {},
    onInspect: () => {},
    onRecap: () => {},
    onDelete: () => {},
    onRenamed: () => {},
  }));

  const button = screen.getByRole("button", { name: "Play recap for Chapter 1" });
  assert.equal(button.hasAttribute("disabled"), true);
  assert.equal(button.getAttribute("title"), "A recap needs enough scene images and captions from this session.");
});

test("Recap button is disabled when recording is busy, regardless of eligibility", (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
  });

  render(React.createElement(SessionList, {
    sessions: [makeSession({ recapEligible: true })],
    activeSessionId: undefined,
    campaignId: "campaign-1",
    recordingBusy: true,
    onContinue: () => {},
    onInspect: () => {},
    onRecap: () => {},
    onDelete: () => {},
    onRenamed: () => {},
  }));

  const button = screen.getByRole("button", { name: "Play recap for Chapter 1" });
  assert.equal(button.hasAttribute("disabled"), true, "Recap button must be disabled when recording is busy");
});

test("Recap button is enabled when eligible and clicking it triggers onRecap", (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
  });

  const target = makeSession({ recapEligible: true });
  const recapped: SessionSummary[] = [];

  render(React.createElement(SessionList, {
    sessions: [target],
    activeSessionId: undefined,
    campaignId: "campaign-1",
    recordingBusy: false,
    onContinue: () => {},
    onInspect: () => {},
    onRecap: (s) => recapped.push(s),
    onDelete: () => {},
    onRenamed: () => {},
  }));

  const button = screen.getByRole("button", { name: "Play recap for Chapter 1" });
  assert.equal(button.hasAttribute("disabled"), false, "Recap button must be enabled");
  assert.equal(button.getAttribute("title"), null, "Eligible recap should not have an ineligibility title");

  fireEvent.click(button);
  assert.deepEqual(recapped, [target]);
});

test("Recap button is disabled with explanation when paid calls are off and recap is not ready", (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
  });

  const session = makeSession({ recapEligible: true, recapStatus: undefined });

  render(React.createElement(SessionList, {
    sessions: [session],
    activeSessionId: undefined,
    campaignId: "campaign-1",
    recordingBusy: false,
    paidCallsEnabled: false,
    onContinue: () => {},
    onInspect: () => {},
    onRecap: () => {},
    onDelete: () => {},
    onRenamed: () => {},
  }));

  const button = screen.getByRole("button", { name: "Play recap for Chapter 1" });
  assert.equal(button.hasAttribute("disabled"), true, "Recap button must be disabled when paid calls are off and recap is not ready");
  assert.match(button.getAttribute("title") || "", /PAID_CALLS_ENABLED/, "Title must explain PAID_CALLS_ENABLED");
});

test("Recap button remains enabled when recap is already ready even if paid calls are off", (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
  });

  const session = makeSession({ recapEligible: true, recapStatus: "READY" });
  const recapped: SessionSummary[] = [];

  render(React.createElement(SessionList, {
    sessions: [session],
    activeSessionId: undefined,
    campaignId: "campaign-1",
    recordingBusy: false,
    paidCallsEnabled: false,
    onContinue: () => {},
    onInspect: () => {},
    onRecap: (s) => recapped.push(s),
    onDelete: () => {},
    onRenamed: () => {},
  }));

  const button = screen.getByRole("button", { name: "Play recap for Chapter 1" });
  assert.equal(button.hasAttribute("disabled"), false, "Existing recap button must stay enabled when paid calls are off");
  fireEvent.click(button);
  assert.deepEqual(recapped, [session]);
});

