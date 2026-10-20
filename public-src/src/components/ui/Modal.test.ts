import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

/**
 * Regression for the "focus jumps out of the field on every live update"
 * bug (DeleteSessionDialog input losing focus while the parent's SSE
 * subscription keeps re-rendering with a fresh inline onClose). Modal's
 * focus-on-open effect used to depend on `onClose`, so any parent re-render
 * that recreated that callback re-ran the effect and yanked focus back to
 * the dialog panel.
 *
 * Sets up a minimal jsdom + testing-library environment ourselves (no
 * project-wide test-DOM harness exists yet) — must run before React/RTL are
 * imported since they read `window`/`document` at import time.
 */
const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "http://localhost/" });
globalThis.window = dom.window as unknown as Window & typeof globalThis;
globalThis.document = dom.window.document;
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.Node = dom.window.Node;
globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => dom.window.setTimeout(() => cb(Date.now()), 0) as unknown as number;
globalThis.cancelAnimationFrame = (id: number) => dom.window.clearTimeout(id);
// jsdom doesn't implement matchMedia; framer-motion only needs the shape below.
const matchMediaStub = () =>
  ({ matches: false, addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {} }) as unknown as MediaQueryList;
dom.window.matchMedia = matchMediaStub;
globalThis.matchMedia = matchMediaStub;

const { render, screen, fireEvent, cleanup } = await import("@testing-library/react");
const React = await import("react");
const { Modal } = await import("./Modal.js");

test("Modal keeps focus on a child input across parent re-renders that pass a new onClose identity", async () => {
  function Harness({ onClose }: { onClose: () => void }) {
    return React.createElement(Modal, {
      open: true,
      onClose,
      title: "Delete session?",
      children: React.createElement("input", { "data-testid": "confirm-input", autoFocus: true }),
    });
  }

  const { rerender } = render(React.createElement(Harness, { onClose: () => {} }));
  const input = screen.getByTestId("confirm-input") as HTMLInputElement;
  input.focus();
  assert.equal(dom.window.document.activeElement, input);

  fireEvent.change(input, { target: { value: "d" } });
  // Simulate the parent re-rendering with a brand-new onClose closure, as
  // SessionTab does on every SSE-driven state update while the dialog is open.
  rerender(React.createElement(Harness, { onClose: () => {} }));

  assert.equal(dom.window.document.activeElement, input, "focus must stay on the input across an onClose identity change");
  cleanup();
});
