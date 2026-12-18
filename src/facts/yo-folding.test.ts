import assert from "node:assert/strict";
import { test } from "node:test";
import type { LLMProvider } from "../llm/provider.js";
import { askGraph } from "./ask.js";
import { evaluateFacts, type GoldenSet } from "./eval.js";
import { foldLabel } from "./extraction.js";
import type { CampaignGraph, FactEdge, FactNode } from "./types.js";

// This file intentionally contains Cyrillic: Russian transcripts spell the same name with
// "ё" or "е" interchangeably, and the fact pipeline folds the two so names still match.

const stamp = "2026-01-01T00:00:00.000Z";

test("foldLabel treats Russian ё and е as the same letter, ignoring case, spaces and underscores", () => {
  assert.equal(foldLabel("Звёздный_Путь"), foldLabel("звездный путь"));
});

test("askGraph keeps an entity the question names with е when the node is stored with ё", async () => {
  const nodes: FactNode[] = [];
  const edges: FactEdge[] = [];
  for (let i = 0; i < 500; i++) {
    nodes.push({ id: `m-${i}`, type: "monster", name: `Monster Number ${i}`, aliases: [], description: "x".repeat(200), firstSeenSessionId: `old-${i}`, updatedAt: stamp });
    nodes.push({ id: `i-${i}`, type: "item", name: `Item ${i}`, aliases: [], description: "y".repeat(200), firstSeenSessionId: `old-${i}`, updatedAt: stamp });
    edges.push({ id: `e-${i}`, type: "owns", fromId: `m-${i}`, toId: `i-${i}`, description: "z".repeat(100), sessionId: `old-${i}`, createdAt: `2020-01-01T00:00:${String(i % 60).padStart(2, "0")}.000Z` });
  }
  nodes[0] = { ...nodes[0], name: "Звёздный" };
  const graph: CampaignGraph = { nodes, edges };

  let sentUser = "";
  const llm: LLMProvider = {
    async complete(req) {
      sentUser = req.user;
      req.onUsage?.({ model: "m", costUsd: 0 });
      return "answer";
    },
  };
  const result = await askGraph(llm, graph, "what does Звездный own?");

  assert.equal(result.pruned, true);
  assert.match(sentUser, /Звёздный/);
  assert.match(sentUser, /Item 0/, "the folded match keeps the entity's one-hop neighbour");
  assert.doesNotMatch(sentUser, /Monster Number 499/);
});

test("evaluateFacts matches golden names to graph nodes across ё/е spelling", () => {
  const golden: GoldenSet = { nodes: [{ id: "P1", name: "Звёздный" }], edges: [], not_nodes: [] };
  const graph: CampaignGraph = {
    nodes: [{ id: "a", name: "Звездный", aliases: [], type: "character", description: "", firstSeenSessionId: "s", updatedAt: "" }],
    edges: [],
  };
  assert.deepEqual(evaluateFacts(graph, golden).nodeRecall, { found: 1, total: 1 });
});
