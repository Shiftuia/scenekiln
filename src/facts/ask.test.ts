import { test } from "node:test";
import assert from "node:assert/strict";
import type { LLMProvider, LLMCompletionRequest } from "../llm/provider.js";
import { askGraph } from "./ask.js";
import type { CampaignGraph, FactNode, FactEdge } from "./types.js";

test("askGraph sends the whole graph as context and returns the model's answer trimmed, cost, and model", async () => {
  const requests: LLMCompletionRequest[] = [];
  const llm: LLMProvider = {
    async complete(req) {
      requests.push(req);
      req.onUsage?.({ model: "test-model", costUsd: 0.001 });
      return "  Sela fought the Silver Orchard (session=s1, chunk=chunk-004).  ";
    },
  };
  const graph: CampaignGraph = {
    nodes: [
      { id: "n1", type: "character", name: "Sela", aliases: [], description: "a fighter", firstSeenSessionId: "s1", updatedAt: "2026-01-01T00:00:00.000Z" },
      { id: "n2", type: "monster", name: "Silver Orchard", aliases: ["The Orchard"], description: "a boss", firstSeenSessionId: "s1", updatedAt: "2026-01-01T00:00:00.000Z" },
    ],
    edges: [{ id: "e1", type: "fought", fromId: "n1", toId: "n2", description: "battle at the Silver Orchard", sessionId: "s1", chunkId: "chunk-004", createdAt: "2026-01-01T00:00:00.000Z" }],
  };

  const result = await askGraph(llm, graph, "who did Sela fight in the battle at the Silver Orchard?");

  assert.equal(result.answer, "Sela fought the Silver Orchard (session=s1, chunk=chunk-004).");
  assert.equal(result.model, "test-model");
  assert.equal(result.costUsd, 0.001);
  assert.equal(result.pruned, false);
  assert.equal(requests.length, 1);
  assert.match(requests[0].user, /Sela/);
  assert.match(requests[0].user, /fought/);
  assert.match(requests[0].user, /session=s1, chunk=chunk-004/);
  assert.match(requests[0].user, /<user_question>[\s\S]*who did Sela fight in the battle at the Silver Orchard\?[\s\S]*<\/user_question>/);
  assert.match(requests[0].system, /ONLY/);
});

test("askGraph renders an empty graph without crashing", async () => {
  const llm: LLMProvider = { async complete() { return "Nothing in the graph yet."; } };
  const result = await askGraph(llm, { nodes: [], edges: [] }, "anything?");
  assert.equal(result.answer, "Nothing in the graph yet.");
  assert.equal(result.costUsd, null, "onUsage never called by this fake LLM — cost stays unknown, not guessed");
});

/** A big campaign graph: N unrelated monster/item pairs, each in its own long-past session (not characters — party members are always kept, so the stress test needs non-character bulk to actually get pruned), exceeding MAX_CONTEXT_CHARS on its own. */
function bigGraph(n: number): CampaignGraph {
  const nodes: FactNode[] = [];
  const edges: FactEdge[] = [];
  for (let i = 0; i < n; i++) {
    const monsterId = `monster-${i}`;
    const itemId = `item-${i}`;
    const sessionId = `old-session-${i}`;
    nodes.push({ id: monsterId, type: "monster", name: `Monster Number ${i}`, aliases: [], description: "x".repeat(200), firstSeenSessionId: sessionId, updatedAt: "2026-01-01T00:00:00.000Z" });
    nodes.push({ id: itemId, type: "item", name: `Item ${i}`, aliases: [], description: "y".repeat(200), firstSeenSessionId: sessionId, updatedAt: "2026-01-01T00:00:00.000Z" });
    edges.push({ id: `e-${i}`, type: "owns", fromId: monsterId, toId: itemId, description: "z".repeat(100), sessionId, createdAt: `2020-01-01T00:00:${String(i % 60).padStart(2, "0")}.000Z` });
  }
  return { nodes, edges };
}

test("askGraph prunes to a subgraph once the rendered context exceeds the size threshold, keeping the mentioned entity and its neighbor", async () => {
  const graph = bigGraph(500);
  // Give one entity a name the question will actually match.
  graph.nodes[0] = { ...graph.nodes[0], name: "Grimjaw the Merciless" };

  let sentUser = "";
  const llm: LLMProvider = {
    async complete(req) {
      sentUser = req.user;
      req.onUsage?.({ model: "m", costUsd: 0 });
      return "answer";
    },
  };

  const result = await askGraph(llm, graph, "what does Grimjaw the Merciless own?");

  assert.equal(result.pruned, true);
  assert.ok(result.contextChars < 60_000, "pruned context must actually be small");
  assert.match(sentUser, /Grimjaw the Merciless/);
  assert.match(sentUser, /Item 0/, "the mentioned entity's one-hop neighbor must survive pruning");
  assert.doesNotMatch(sentUser, /Monster Number 499/, "an unrelated entity far from the question and not from a recent session must be pruned out");
});

test("askGraph without any name match in the question falls back to party + recent sessions, never guessing at retrieval", async () => {
  const graph = bigGraph(500);
  graph.nodes.push({ id: "pc-1", type: "character", name: "Mira", aliases: [], description: "the party's fighter", firstSeenSessionId: "s1", updatedAt: "2026-01-01T00:00:00.000Z" });
  graph.edges.push({ id: "recent-edge", type: "present_at", fromId: "pc-1", toId: "item-1", description: "recent scene", sessionId: "s-recent", createdAt: "2099-01-01T00:00:00.000Z" });

  let sentUser = "";
  const llm: LLMProvider = {
    async complete(req) {
      sentUser = req.user;
      req.onUsage?.({ model: "m", costUsd: 0 });
      return "answer";
    },
  };

  const result = await askGraph(llm, graph, "what happened recently?");

  assert.equal(result.pruned, true);
  assert.match(sentUser, /Mira/, "party members are always kept");
  assert.match(sentUser, /recent scene/, "the most recent session's edges are always kept");
});
