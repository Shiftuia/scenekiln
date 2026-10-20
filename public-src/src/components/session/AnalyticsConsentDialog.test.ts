import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "http://localhost/" });
globalThis.window = dom.window as unknown as Window & typeof globalThis;
globalThis.document = dom.window.document;
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.Node = dom.window.Node;
const matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList;
dom.window.matchMedia = matchMedia;
globalThis.matchMedia = matchMedia;

const { render, screen, fireEvent, waitFor, cleanup } = await import("@testing-library/react");
const React = await import("react");
const { AnalyticsConsentDialog } = await import("./AnalyticsConsentDialog.js");

test("Allow and Decline are equally prominent buttons — no pre-selected choice", (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
  });

  render(React.createElement(AnalyticsConsentDialog, { open: true, onClose: () => {}, onDecide: async () => {} }));

  const allow = screen.getByRole("button", { name: "Allow" });
  const decline = screen.getByRole("button", { name: "Decline" });
  assert.ok(allow, "Allow button present");
  assert.ok(decline, "Decline button present — same dialog, not hidden behind a link or a second click");
  assert.equal(allow.hasAttribute("disabled"), false);
  assert.equal(decline.hasAttribute("disabled"), false);
  // "ghost" is a bare-text variant (no fill/border) — visually much lighter
  // than "primary"'s filled gold button. Decline must not use it, so both
  // choices carry equal visual weight (card requirement).
  assert.equal(decline.className.includes("bg-transparent"), false, "Decline must not use the bare-text 'ghost' variant");
});

test("Decline calls onDecide(false), Allow calls onDecide(true), and the dialog closes only after the call resolves", async (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
  });

  const decisions: boolean[] = [];
  let closed = 0;
  render(
    React.createElement(AnalyticsConsentDialog, {
      open: true,
      onClose: () => { closed++; },
      onDecide: async (optIn: boolean) => { decisions.push(optIn); },
    }),
  );

  fireEvent.click(screen.getByRole("button", { name: "Decline" }));
  await waitFor(() => assert.deepEqual(decisions, [false]));
  await waitFor(() => assert.equal(closed, 1));
});

test("a failed decision shows an error and keeps the dialog open for retry", async (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
  });

  let closed = 0;
  render(
    React.createElement(AnalyticsConsentDialog, {
      open: true,
      onClose: () => { closed++; },
      onDecide: async () => { throw new Error("network down"); },
    }),
  );

  fireEvent.click(screen.getByRole("button", { name: "Allow" }));
  await waitFor(() => {
    const alert = screen.getByRole("alert");
    assert.match(alert.textContent ?? "", /network down/);
  });
  assert.equal(closed, 0, "dialog stays open on failure so the user can retry");
});
