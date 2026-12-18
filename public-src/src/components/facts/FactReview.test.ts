import assert from "node:assert/strict";
import { test } from "node:test";
import { reviewCandidates } from "./FactReview.js";
import type { CampaignGraph } from "../../lib/types.js";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/" });
globalThis.window = dom.window as unknown as Window & typeof globalThis;
globalThis.document = dom.window.document;
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.Node = dom.window.Node;
globalThis.Element = dom.window.Element;
const { render, screen, waitFor, cleanup } = await import("@testing-library/react");
const React = await import("react");
const { FactReview } = await import("./FactReview.js");

test("review list shows only unreviewed low facts from this session by default, with optional medium", () => {
  const graph: CampaignGraph = {
    nodes: [
      { id: "n1", name: "A", type: "character", aliases: [], description: "", firstSeenSessionId: "s1", updatedAt: "", confidence: "low", reviewStatus: "unreviewed" },
      { id: "n2", name: "B", type: "character", aliases: [], description: "", firstSeenSessionId: "s1", updatedAt: "", confidence: "medium", reviewStatus: "unreviewed" },
      { id: "n3", name: "C", type: "character", aliases: [], description: "", firstSeenSessionId: "s1", updatedAt: "", confidence: "high", reviewStatus: "unreviewed" },
      { id: "n4", name: "D", type: "character", aliases: [], description: "", firstSeenSessionId: "s2", updatedAt: "", confidence: "low", reviewStatus: "unreviewed" },
      { id: "n5", name: "E", type: "character", aliases: [], description: "", firstSeenSessionId: "s1", updatedAt: "", confidence: "low", reviewStatus: "confirmed" },
    ],
    edges: [{ id: "e1", type: "met", fromId: "n1", toId: "n2", description: "", sessionId: "s1", createdAt: "", certainty: "low", reviewStatus: "unreviewed" }],
  };
  assert.deepEqual(reviewCandidates(graph, "s1", false).nodes.map((n) => n.id), ["n1"]);
  assert.deepEqual(reviewCandidates(graph, "s1", false).edges.map((e) => e.id), ["e1"]);
  assert.deepEqual(reviewCandidates(graph, "s1", true).nodes.map((n) => n.id), ["n1", "n2"]);
});

test("fact review displays the cited quote from the chunk list", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { cleanup(); globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => Response.json({ ok: true, chunks: [{
    id: "chunk-001", evidence: [{ who: ["Mira"], target: "Tobin", evidence: { quote: "I hand the ring to Tobin", timecode: "00:01" } }],
  }] });
  const graph: CampaignGraph = {
    nodes: [
      { id: "a", name: "Mira", type: "character", aliases: [], description: "", firstSeenSessionId: "s1", updatedAt: "", confidence: "high" },
      { id: "b", name: "Tobin", type: "character", aliases: [], description: "", firstSeenSessionId: "s1", updatedAt: "", confidence: "high" },
    ],
    edges: [{ id: "e", fromId: "a", toId: "b", type: "gave", description: "", sessionId: "s1", chunkId: "chunk-001", createdAt: "", certainty: "low", reviewStatus: "unreviewed" }],
  };
  render(React.createElement(FactReview, { campaignId: "c1", sessionId: "s1", graph, onChanged: async () => {} }));
  await waitFor(() => assert.ok(screen.getByText("«I hand the ring to Tobin» — chunk-001 · 00:01")));
  assert.equal(screen.queryByText(/quote unavailable/), null);
});
