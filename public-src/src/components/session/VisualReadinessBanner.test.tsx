import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "http://localhost/" });
globalThis.window = dom.window as unknown as Window & typeof globalThis;
globalThis.document = dom.window.document;
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.Node = dom.window.Node;

const { render, screen, fireEvent, cleanup } = await import("@testing-library/react");
const React = await import("react");
const { VisualReadinessBanner } = await import("./VisualReadinessBanner.js");
import type { VisualReadiness } from "../../lib/types.js";

function readinessWith(status: "stale" | "generating" | "ready" | "failed", extra: Partial<VisualReadiness["characters"][number]> = {}): VisualReadiness {
  return {
    ready: status === "ready",
    readyCount: status === "ready" ? 1 : 0,
    total: 1,
    reasons: status === "ready" ? [] : [{ code: status === "failed" ? "VISUALS_FAILED" : status === "generating" ? "VISUALS_GENERATING" : "VISUALS_STALE" }],
    characters: [{ name: "Grimm", status, ...extra }],
    failedNames: status === "failed" ? ["Grimm"] : [],
    myRole: "owner",
  };
}

test("VisualReadinessBanner: queued (stale) status shows no retry button", (t) => {
  t.after(() => { cleanup(); dom.window.document.body.innerHTML = ""; });
  render(React.createElement(VisualReadinessBanner, { readiness: readinessWith("stale"), isOwner: true, paidCallsEnabled: true, onRetry: () => {} }));
  assert.ok(screen.getByText(/queued/));
  assert.equal(screen.queryByRole("button", { name: /Retry now/ }), null);
});

test("VisualReadinessBanner: generating status shows no retry button", (t) => {
  t.after(() => { cleanup(); dom.window.document.body.innerHTML = ""; });
  render(React.createElement(VisualReadinessBanner, { readiness: readinessWith("generating"), isOwner: true, paidCallsEnabled: true, onRetry: () => {} }));
  assert.ok(screen.getByText(/generating/));
  assert.equal(screen.queryByRole("button", { name: /Retry now/ }), null);
});

test("VisualReadinessBanner: ready status renders nothing (readiness.ready === true)", (t) => {
  t.after(() => { cleanup(); dom.window.document.body.innerHTML = ""; });
  const { container } = render(React.createElement(VisualReadinessBanner, { readiness: readinessWith("ready"), isOwner: true, paidCallsEnabled: true, onRetry: () => {} }));
  assert.equal(container.textContent, "");
});

test("VisualReadinessBanner: failed status shows the real reason and an active Retry for the owner with paid calls on", (t) => {
  t.after(() => { cleanup(); dom.window.document.body.innerHTML = ""; });
  const readiness = readinessWith("failed", { error: "PAID_CALLS_ENABLED is not set to true", retryAt: undefined });
  let retried = false;
  render(React.createElement(VisualReadinessBanner, { readiness, isOwner: true, paidCallsEnabled: true, onRetry: () => { retried = true; } }));
  assert.ok(screen.getByText(/failed/));
  assert.match(screen.getByText(/PAID_CALLS_ENABLED/).textContent ?? "", /PAID_CALLS_ENABLED/);
  const button = screen.getByRole("button", { name: /Retry now/ }) as HTMLButtonElement;
  assert.equal(button.disabled, false);
  fireEvent.click(button);
  assert.equal(retried, true);
});

test("VisualReadinessBanner: failed status disables Retry with an explanation while paid calls are off", (t) => {
  t.after(() => { cleanup(); dom.window.document.body.innerHTML = ""; });
  const readiness = readinessWith("failed", { error: "PAID_CALLS_ENABLED is not set to true" });
  render(React.createElement(VisualReadinessBanner, { readiness, isOwner: true, paidCallsEnabled: false, onRetry: () => { throw new Error("must not be called"); } }));
  const button = screen.getByRole("button", { name: /Retry now/ }) as HTMLButtonElement;
  assert.equal(button.disabled, true);
  assert.match(button.title, /PAID_CALLS_ENABLED/);
});

test("VisualReadinessBanner: failed status hides Retry entirely for a non-owner", (t) => {
  t.after(() => { cleanup(); dom.window.document.body.innerHTML = ""; });
  const readiness = { ...readinessWith("failed", { error: "boom" }), myRole: "player" as const };
  render(React.createElement(VisualReadinessBanner, { readiness, isOwner: false, paidCallsEnabled: true, onRetry: () => { throw new Error("must not be called"); } }));
  assert.equal(screen.queryByRole("button", { name: /Retry now/ }), null);
});
