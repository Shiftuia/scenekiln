import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "http://localhost/" });
globalThis.window = dom.window as unknown as Window & typeof globalThis;
globalThis.document = dom.window.document;
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.Node = dom.window.Node;

const { render, screen, cleanup } = await import("@testing-library/react");
const React = await import("react");
const { SessionLifecycleBanner } = await import("./SessionLifecycleBanner.js");

/**
 * UX-B1: server lifecycle=DISCONNECTED with no recorder
 * in this tab is the "tab was closed/refreshed" case TransportBar already
 * renders as "Recording interrupted". SessionLifecycleBanner must stay
 * silent for it — rendering its own "No connection to the browser" banner here too
 * would put two different, contradictory messages on screen for one fact,
 * the exact defect this regression test guards.
 */
test("SessionLifecycleBanner renders nothing for DISCONNECTED when this tab has no recorder (TransportBar owns that state)", (t) => {
  t.after(() => { cleanup(); dom.window.document.body.innerHTML = ""; });
  render(
    React.createElement(SessionLifecycleBanner, {
      state: { lifecycle: "DISCONNECTED" } as never,
      onContinue: () => {},
      onStop: () => {},
      hasRecorder: false,
    }),
  );
  assert.equal(screen.queryByText(/No connection to the browser/), null, "must not render a second, conflicting banner");
});

test("SessionLifecycleBanner still warns for DISCONNECTED when this tab holds the recorder (a genuinely reconnecting tab, not a dead one)", (t) => {
  t.after(() => { cleanup(); dom.window.document.body.innerHTML = ""; });
  render(
    React.createElement(SessionLifecycleBanner, {
      state: { lifecycle: "DISCONNECTED" } as never,
      onContinue: () => {},
      onStop: () => {},
      hasRecorder: true,
    }),
  );
  assert.ok(screen.getByText(/No connection to the browser/), "still surfaces the reconnecting-tab warning");
});

test("SessionLifecycleBanner PAUSED prompt is unaffected by hasRecorder", (t) => {
  t.after(() => { cleanup(); dom.window.document.body.innerHTML = ""; });
  render(
    React.createElement(SessionLifecycleBanner, {
      state: { lifecycle: "PAUSED" } as never,
      onContinue: () => {},
      onStop: () => {},
      hasRecorder: false,
    }),
  );
  assert.ok(screen.getByText(/Looks like the game has ended/), "PAUSED prompt still renders regardless of hasRecorder");
});
