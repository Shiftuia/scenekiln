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
const { ConsentDialog } = await import("./ConsentDialog.js");

test("recording consent only closes after the server accepts, and failed consent can be retried", async (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
  });

  let resolveRequest: ((value: void) => void) | undefined;
  let attempts = 0;
  let closed = 0;
  render(React.createElement(ConsentDialog, {
    open: true,
    onClose: () => { closed++; },
    onConfirm: async () => {
      attempts++;
      if (attempts === 1) throw new Error("Consent not saved");
      await new Promise<void>((resolve) => { resolveRequest = resolve; });
    },
  }));
  fireEvent.click(screen.getByRole("button", { name: /Everyone agreed/ }));
  await waitFor(() => assert.match(screen.getByRole("alert").textContent ?? "", /Consent not saved/));
  assert.equal(closed, 0);
  fireEvent.click(screen.getByRole("button", { name: /Everyone agreed/ }));
  await waitFor(() => assert.equal(screen.getByRole("button", { name: "Cancel" }).hasAttribute("disabled"), true));
  assert.equal(closed, 0);
  resolveRequest?.();
  await waitFor(() => assert.equal(closed, 1));
  assert.equal(screen.queryByRole("alert"), null);
});
