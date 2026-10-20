import { test } from "node:test";
import assert from "node:assert/strict";
import { nodeHasLiveConnections, connectionCount } from "./graph-editor-helpers.js";
import type { FactEdge } from "../../lib/types.js";

function edge(fromId: string, toId: string): FactEdge {
  return { id: `${fromId}-${toId}`, type: "related to", fromId, toId, description: "", sessionId: "s1", createdAt: new Date().toISOString() };
}

test("nodeHasLiveConnections is false for a node with no edges — delete confirmation should be a single click", () => {
  assert.equal(nodeHasLiveConnections([edge("a", "b")], "c"), false);
});

test("nodeHasLiveConnections is true whether the node is the edge's source or target — confirmation gates both directions", () => {
  assert.equal(nodeHasLiveConnections([edge("a", "b")], "a"), true);
  assert.equal(nodeHasLiveConnections([edge("a", "b")], "b"), true);
});

test("connectionCount tallies edges in either direction and ignores unrelated ones", () => {
  const edges = [edge("a", "b"), edge("b", "c"), edge("d", "e")];
  assert.equal(connectionCount(edges, "b"), 2);
  assert.equal(connectionCount(edges, "a"), 1);
  assert.equal(connectionCount(edges, "z"), 0);
});
