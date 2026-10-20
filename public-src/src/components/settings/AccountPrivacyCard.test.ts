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
globalThis.Blob = dom.window.Blob;
globalThis.URL.createObjectURL = ((): string => "blob:mock-export") as typeof URL.createObjectURL;
globalThis.URL.revokeObjectURL = () => undefined;
const raf = (cb: FrameRequestCallback) => dom.window.setTimeout(() => cb(Date.now()), 0) as unknown as number;
const caf = (id: number) => dom.window.clearTimeout(id);
globalThis.requestAnimationFrame = raf;
dom.window.requestAnimationFrame = raf;
globalThis.cancelAnimationFrame = caf;
dom.window.cancelAnimationFrame = caf;

const { render, screen, fireEvent, cleanup, waitFor, act } = await import("@testing-library/react");
const React = await import("react");
const { AccountPrivacyCard } = await import("./AccountPrivacyCard.js");

test("delete button is disabled until 'delete' is confirmed in any casing with whitespace", (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
  });

  render(React.createElement(AccountPrivacyCard));

  const input = screen.getByRole("textbox");
  const button = screen.getByRole("button", { name: "Delete my account" });

  assert.equal(button.hasAttribute("disabled"), true, "initially disabled");

  fireEvent.change(input, { target: { value: "del" } });
  assert.equal(button.hasAttribute("disabled"), true, "partial input still disabled");

  fireEvent.change(input, { target: { value: "  DELETE  " } });
  assert.equal(button.hasAttribute("disabled"), false, "uppercase trimmed input enables delete button");

  fireEvent.change(input, { target: { value: "Delete" } });
  assert.equal(button.hasAttribute("disabled"), false, "mixed case enables delete button");
});

test("failed account deletion displays error message in alert role", async (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
  });

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/account" && init?.method === "DELETE") {
      return new Response(JSON.stringify({ error: "Active sessions must be stopped first" }), {
        status: 409,
        headers: { "Content-Type": "application/json" },
      });
    }
    throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${url}`);
  }) as typeof fetch;

  render(React.createElement(AccountPrivacyCard));

  const input = screen.getByRole("textbox");
  fireEvent.change(input, { target: { value: "delete" } });

  const button = screen.getByRole("button", { name: "Delete my account" });
  await act(async () => {
    fireEvent.click(button);
  });

  await waitFor(() => {
    const alert = screen.getByRole("alert");
    assert.match(alert.textContent ?? "", /Active sessions must be stopped first/);
  });
});

test("export account triggers export download request", async (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
  });

  let exported = false;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url === "/api/account/export") {
      exported = true;
      return new Response(JSON.stringify({ campaigns: [], email: "test@example.com" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    throw new Error(`Unexpected request: ${url}`);
  }) as typeof fetch;

  render(React.createElement(AccountPrivacyCard));

  const exportBtn = screen.getByRole("button", { name: "Export my account data" });
  await act(async () => {
    fireEvent.click(exportBtn);
  });

  await waitFor(() => assert.equal(exported, true, "export endpoint called"));
});
