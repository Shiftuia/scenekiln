import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/" });
globalThis.window = dom.window as unknown as Window & typeof globalThis;
globalThis.document = dom.window.document;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.Node = dom.window.Node;
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });

const { render, screen, fireEvent, waitFor, cleanup } = await import("@testing-library/react");
const React = await import("react");
const { useSessions } = await import("./useSessions.js");
const originalFetch = globalThis.fetch;

function SessionProbe() {
  const { sessions, refresh, connectionLost } = useSessions("camp-1");
  return React.createElement("div", null,
    React.createElement("span", null, sessions.map((s) => s.id).join(",") || "EMPTY"),
    connectionLost && React.createElement("span", { role: "status" }, "No connection, retrying…"),
    React.createElement("button", { onClick: () => void refresh() }, "Refresh"),
  );
}

test("useSessions backs off failed background polls and resumes after recovery", async (t) => {
  t.after(() => { cleanup(); globalThis.fetch = originalFetch; globalThis.setTimeout = originalSetTimeout; });
  const delays: number[] = [];
  const originalSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((handler: TimerHandler, delay?: number, ...args: unknown[]) => {
    if (delay === 5000 || delay === 10000) {
      delays.push(delay);
      return originalSetTimeout(handler, 1000, ...args);
    }
    return originalSetTimeout(handler, delay, ...args);
  }) as typeof setTimeout;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    if (calls === 2) throw new Error("network unavailable");
    return { ok: true, json: async () => [{ id: calls === 1 ? "s1" : "s2" }] } as Response;
  }) as typeof fetch;

  render(React.createElement(SessionProbe));
  await screen.findByText("s1", {}, { timeout: 4000 });
  await screen.findByRole("status", {}, { timeout: 4000 });
  assert.ok(screen.getByText("s1"));
  await screen.findByText("s2", {}, { timeout: 4000 });
  assert.equal(screen.queryByRole("status"), null);
  assert.deepEqual(delays.slice(0, 2), [5000, 10000]);
});

test("useSessions keeps the last list on a failed refresh and clears the warning after recovery", async (t) => {
  t.after(() => { cleanup(); globalThis.fetch = originalFetch; });
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    if (calls === 2) throw new Error("network unavailable");
    return { ok: true, json: async () => calls === 1 ? [{ id: "s1" }, { id: "s2" }] : [{ id: "s3" }] } as Response;
  }) as typeof fetch;

  render(React.createElement(SessionProbe));
  await screen.findByText("s1,s2");
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await screen.findByRole("status");
  assert.ok(screen.getByText("s1,s2"));
  assert.equal(screen.queryByText("EMPTY"), null);
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() => assert.ok(screen.getByText("s3")));
  assert.equal(screen.queryByRole("status"), null);
});
