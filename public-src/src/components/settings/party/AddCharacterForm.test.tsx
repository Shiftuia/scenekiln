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
const { AddCharacterForm } = await import("./AddCharacterForm.js");

test("FE-08: AddCharacterForm disables submit button and blocks duplicate submit while in flight", async () => {
  let fetchCalls = 0;
  let resolveFetch: () => void = () => {};

  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((_url: string, _init?: RequestInit) => {
    fetchCalls++;
    return new Promise((resolve) => {
      resolveFetch = () => {
        resolve(new Response(JSON.stringify({ ok: true, characters: [{ id: "c1" }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }));
      };
    });
  }) as typeof fetch;

  try {
    render(React.createElement(AddCharacterForm, { campaignId: "c1", onAdded: () => {} }));
    fireEvent.click(screen.getByRole("button", { name: /Add a character/i }));
    const nameInput = screen.getByPlaceholderText("Name");
    const descInput = screen.getByPlaceholderText("Description (appearance, role, personality)");
    const submitBtn = screen.getByRole("button", { name: "Add character" });

    fireEvent.change(nameInput, { target: { value: "Hero" } });
    fireEvent.change(descInput, { target: { value: "A brave warrior" } });

    fireEvent.click(submitBtn);
    assert.equal(fetchCalls, 1);
    assert.equal(submitBtn.hasAttribute("disabled"), true, "Button should be disabled during submit");

    fireEvent.click(submitBtn);
    assert.equal(fetchCalls, 1, "Duplicate submit should not fire another request");

    resolveFetch();
  } finally {
    cleanup();
    globalThis.fetch = originalFetch;
  }
});
