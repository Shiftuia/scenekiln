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
const { ChunkList } = await import("./ChunkList.js");

const failedChunk = { id: "chunk-003", index: 2, status: "FAILED" as const, error: "llm timeout" };

for (const paidCallsEnabled of [true, false]) {
  test(`ChunkList: failed segment remains inspectable with paid calls ${paidCallsEnabled}`, (t) => {
    const confirm = dom.window.confirm;
    t.after(() => { cleanup(); dom.window.confirm = confirm; });
    let selected: string | undefined;
    let retries = 0;
    let confirmations = 0;
    dom.window.confirm = () => { confirmations++; return true; };
    render(React.createElement(ChunkList, {
      chunks: [failedChunk], retryingIds: new Set([failedChunk.id]), paidCallsEnabled,
      onSelect: (id) => { selected = id; }, onRetry: () => { retries++; },
    }));
    fireEvent.click(screen.getByRole("button", { name: "chunk-003" }));
    assert.equal(selected, failedChunk.id);
    assert.equal(retries, 0);
    assert.equal(confirmations, 0);
  });
}

test("ChunkList: Retry is disabled with an explanation while paid calls are off", async (t) => {
  t.after(() => { cleanup(); dom.window.document.body.innerHTML = ""; });
  const onRetry = () => { throw new Error("must not be called while paid calls are off"); };
  render(React.createElement(ChunkList, { chunks: [failedChunk], retryingIds: new Set<string>(), onSelect: () => {}, onRetry, paidCallsEnabled: false }));
  const button = screen.getByRole("button", { name: /Retry chunk-003/ }) as HTMLButtonElement;
  assert.equal(button.disabled, true);
  assert.match(button.title, /PAID_CALLS_ENABLED/);
  fireEvent.click(button);
});

test("ChunkList: Retry requires confirmation and only fires onRetry when confirmed", async (t) => {
  t.after(() => { cleanup(); dom.window.document.body.innerHTML = ""; dom.window.confirm = undefined as unknown as typeof window.confirm; });
  let confirmCalls = 0;
  let retryCalls = 0;
  dom.window.confirm = (() => { confirmCalls++; return false; }) as typeof window.confirm;
  render(React.createElement(ChunkList, { chunks: [failedChunk], retryingIds: new Set<string>(), onSelect: () => {}, onRetry: () => { retryCalls++; }, paidCallsEnabled: true }));
  const button = screen.getByRole("button", { name: /Retry chunk-003/ }) as HTMLButtonElement;
  assert.equal(button.disabled, false);
  fireEvent.click(button);
  assert.equal(confirmCalls, 1, "a declined retry must ask for confirmation first");
  assert.equal(retryCalls, 0, "declining the confirmation must not call onRetry");

  dom.window.confirm = (() => { confirmCalls++; return true; }) as typeof window.confirm;
  fireEvent.click(button);
  assert.equal(retryCalls, 1, "confirming must call onRetry exactly once");
});

test("ChunkList: an in-flight retry shows (retrying…) and stays disabled regardless of the paid-calls flag", async (t) => {
  t.after(() => { cleanup(); dom.window.document.body.innerHTML = ""; });
  render(React.createElement(ChunkList, { chunks: [failedChunk], retryingIds: new Set(["chunk-003"]), onSelect: () => {}, onRetry: () => {}, paidCallsEnabled: true }));
  const button = screen.getByRole("button", { name: /Retrying chunk-003/ }) as HTMLButtonElement;
  assert.equal(button.disabled, true);
  assert.match(button.textContent ?? "", /retrying…/);
});
