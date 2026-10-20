import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import type { SessionSummary } from "../../lib/types.js";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/" });
globalThis.window = dom.window as unknown as Window & typeof globalThis;
globalThis.document = dom.window.document;
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.Node = dom.window.Node;
const { render, screen, fireEvent, cleanup, act } = await import("@testing-library/react");
const React = await import("react");
const { SessionInspector } = await import("./SessionInspector.js");
const session: SessionSummary = {
  id: "session-1", campaignId: "campaign-1", createdAt: "", updatedAt: "", sequenceNumber: 1,
  recordedSeconds: 0, chunkCount: 2, doneCount: 2, failedCount: 0, hasImage: false,
};

for (const switchSession of [false, true]) {
  test(`SessionInspector ignores stale detail after ${switchSession ? "session change" : "reverse-order responses"}`, async (t) => {
    const fetch = globalThis.fetch;
    t.after(() => { cleanup(); globalThis.fetch = fetch; });
    const pending = new Map<string, (response: Response) => void>();
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/chunks")) return Response.json({ chunks: [{ id: "chunk-001" }, { id: "chunk-002" }] });
      return new Promise<Response>((resolve) => pending.set(url, resolve));
    };
    const props = { campaignId: "campaign-1", session, recordingBusy: false, onContinue: () => {} };
    const view = render(React.createElement(SessionInspector, props));
    fireEvent.click(await screen.findByRole("button", { name: "Segment 1" }));
    if (switchSession) {
      view.rerender(React.createElement(SessionInspector, { ...props, session: { ...session, id: "session-2" } }));
    }
    fireEvent.click(await screen.findByRole("button", { name: "Segment 2" }));
    const entries = [...pending.values()];
    assert.equal(entries.length, 2);
    await act(async () => { entries[1](Response.json({ transcript: "Latest transcript" })); });
    assert.ok(screen.getByText("Latest transcript"));
    await act(async () => { entries[0](Response.json({ transcript: "Stale transcript" })); });
    assert.ok(screen.getByText("Latest transcript"));
    assert.equal(screen.queryByText("Stale transcript"), null);
  });
}
