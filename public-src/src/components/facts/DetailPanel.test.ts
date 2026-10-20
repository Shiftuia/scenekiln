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
globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => dom.window.setTimeout(() => cb(Date.now()), 0) as unknown as number;
globalThis.cancelAnimationFrame = (id: number) => dom.window.clearTimeout(id);
const matchMediaStub = () =>
  ({ matches: false, addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {} }) as unknown as MediaQueryList;
dom.window.matchMedia = matchMediaStub;
globalThis.matchMedia = matchMediaStub;

const { render, screen, fireEvent, cleanup } = await import("@testing-library/react");
const React = await import("react");
const { MemoryRouter } = await import("react-router-dom");
const { DetailPanel } = await import("./DetailPanel.js");
import type { CampaignGraph } from "../../lib/types.js";

const graph: CampaignGraph = {
  nodes: [
    { id: "a", name: "SIR_BRIAN", type: "character", aliases: [], description: "A knight", firstSeenSessionId: "s1", updatedAt: "" },
    { id: "b", name: "silver_sword", type: "item", aliases: [], description: "A blade", firstSeenSessionId: "s1", updatedAt: "" },
  ],
  edges: [
    { id: "old", fromId: "a", toId: "b", type: "held_by", description: "was found", sessionId: "s1", chunkId: "c1", createdAt: "" },
    { id: "latest", fromId: "a", toId: "b", type: "owns", description: "now owns it", sessionId: "s2", chunkId: "c2", createdAt: "", supersedes: "old" },
  ],
};

test("connection selection navigates to the other graph node and superseded facts stay in history", (t) => {
  t.after(() => {
    cleanup();
    dom.window.document.body.innerHTML = "";
  });

  const selected: string[] = [];
  render(React.createElement(MemoryRouter, {}, React.createElement(DetailPanel, {
    campaignId: "campaign-1", graph, node: graph.nodes[0], onClose: () => {}, onEdit: () => {}, onSelectNode: (id: string) => selected.push(id),
  })));

  assert.ok(screen.getByText("Connections (1)"));
  assert.ok(screen.getByText("now owns it"));

  const details = screen.getByText("1 earlier revision").closest("details");
  assert.equal(details?.open, false, "superseded revision is initially collapsed in details");

  fireEvent.click(screen.getByRole("button", { name: "Silver Sword" }));
  assert.deepEqual(selected, ["b"]);

  fireEvent.click(screen.getByText("1 earlier revision"));
  assert.equal(details?.open, true, "history details expand on click");
  assert.ok(screen.getByText(/was found/));
});
