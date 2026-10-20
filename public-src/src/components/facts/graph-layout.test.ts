import assert from "node:assert/strict";
import { test } from "node:test";
import type { Node, Edge } from "@xyflow/react";
import type { FactGraphNodeData, FactGraphEdgeData } from "./types.js";
import {
  buildElements,
  circleLayout,
  computeFocusId,
  computeNeighborhood,
  dagreLayout,
  humanizeLabel,
  isolatedGridLayout,
  labelFontSize,
  latestEdges,
  layoutBBox,
  nodeFootprint,
  organicLayout,
  sizeForDegree,
  splitByDegree,
} from "./graph-layout.js";
import type { CampaignGraph } from "../../lib/types.js";

function node(id: string, label: string, degree = 1, size = 64): Node<FactGraphNodeData> {
  return { id, position: { x: 0, y: 0 }, data: { label, type: "character", degree, size, aliasCount: 0 } };
}

test("graph separates isolated mentions below the connected core without overlapping long labels", () => {
  const nodes = [node("a", "A long descriptive character name"), node("b", "B"), node("c", "ISOLATED_MENTION", 0), node("d", "Another long isolated name", 0)];
  const { core, isolated } = splitByDegree(nodes);
  assert.deepEqual(core.map((n) => n.id), ["a", "b"]);
  assert.deepEqual(isolated.map((n) => n.id), ["c", "d"]);
  const positioned = dagreLayout(circleLayout(core), [{ id: "ab", source: "a", target: "b" }]);
  const coreBottom = layoutBBox(positioned).maxY;
  const grid = isolatedGridLayout(isolated, coreBottom + 100);
  assert.ok(grid.every((n) => n.position.y > coreBottom));
  assert.ok(grid[1].position.x - grid[0].position.x > nodeFootprint(grid[0].data));
  assert.ok(positioned[1].position.x > positioned[0].position.x, "structured layout follows edge direction");
});

test("circle and organic layouts are finite, static and reproducible for the same graph", () => {
  const nodes = Array.from({ length: 5 }, (_, i) => node(String(i), `Long character name ${i}`));
  const edges = nodes.slice(1).map((n) => ({ id: n.id, source: "0", target: n.id }));
  const circle = circleLayout(nodes);
  assert.equal(new Set(circle.map((n) => `${n.position.x},${n.position.y}`)).size, nodes.length);
  const once = organicLayout(circle, edges);
  const twice = organicLayout(circle, edges);
  assert.deepEqual(once.map((n) => n.position), twice.map((n) => n.position));
  assert.ok(once.every((n) => Number.isFinite(n.position.x) && Number.isFinite(n.position.y)));
  assert.deepEqual(nodes.map((n) => n.position), Array.from({ length: 5 }, () => ({ x: 0, y: 0 })), "layout does not mutate its input");

  // A 0-tick simulation is a no-op (force sim never runs) and would pass every check
  // above by just returning `circle` unchanged — assert the physics actually ran:
  // every node moved off its starting spot, and no two circles end up overlapping
  // (collide force's whole job), neither of which a zero-tick stub satisfies.
  const moved = once.filter((n, i) => {
    const start = circle[i].position;
    return Math.abs(n.position.x - start.x) > 1 || Math.abs(n.position.y - start.y) > 1;
  });
  assert.ok(moved.length > 0, "organic layout must actually displace nodes from their starting circle positions");
  for (let i = 0; i < once.length; i++) {
    for (let j = i + 1; j < once.length; j++) {
      const a = once[i], b = once[j];
      const dist = Math.hypot(a.position.x - b.position.x, a.position.y - b.position.y);
      const minSeparation = (nodeFootprint(a.data) + nodeFootprint(b.data)) / 2;
      assert.ok(dist >= minSeparation - 1, `collide force must keep node circles from overlapping (got ${dist.toFixed(1)}px apart, need >= ${minSeparation.toFixed(1)}px)`);
    }
  }
});

test("machine identifiers are humanized without changing real names", () => {
  assert.equal(humanizeLabel("RING_OF_INVISIBILITY"), "Ring Of Invisibility");
  assert.equal(humanizeLabel("ring_of_invisibility"), "Ring Of Invisibility");
  assert.equal(humanizeLabel("Sir John_the_Third"), "Sir John_the_Third");
});

test("sizeForDegree scales smoothly with edge degree and stays bounded", () => {
  assert.equal(sizeForDegree(0, 0), 64, "empty/zero max degree returns baseline");
  assert.equal(sizeForDegree(0, 10), 64, "degree 0 returns baseline");
  assert.equal(sizeForDegree(10, 10), 120, "max degree returns maximum bounded size");
  const half = sizeForDegree(5, 20); // 5/20 = 0.25, sqrt(0.25) = 0.5 -> 64 + 0.5 * 56 = 92
  assert.equal(half, 92, "intermediate degree scales via sqrt curve");
});

test("labelFontSize and nodeFootprint prevent overlapping text on large or wide labels", () => {
  assert.equal(Math.round(labelFontSize(64)), 13, "default node size has ~13px font");
  assert.equal(labelFontSize(10), 11, "font size clamps to minimum 11px");
  assert.equal(labelFontSize(300), 14, "font size clamps to maximum 14px");

  const shortNode = node("s", "Elf", 1, 64);
  const longNode = node("l", "Sir Bartholomew the Ever-Watchful Protector", 1, 64);
  assert.ok(nodeFootprint(longNode.data) > nodeFootprint(shortNode.data), "long label reserves wider footprint");
  assert.ok(nodeFootprint(longNode.data) > 64 + 16, "footprint exceeds raw node size plus margin");
});

test("neighborhood focus isolates incident edges and direct neighbors while dimming unrelated elements", () => {
  const nodes = [node("a", "Alice"), node("b", "Bob"), node("c", "Charlie"), node("d", "Diana")];
  const edges: Edge<FactGraphEdgeData>[] = [
    { id: "e1", source: "a", target: "b" },
    { id: "e2", source: "c", target: "a" },
    { id: "e3", source: "c", target: "d" },
  ];

  const focusA = computeNeighborhood("a", edges);
  assert.deepEqual(Array.from(focusA.nodeIds).sort(), ["a", "b", "c"], "direct neighbors in both directions are included");
  assert.deepEqual(Array.from(focusA.edgeIds).sort(), ["e1", "e2"], "only incident edges are included");
  assert.equal(focusA.nodeIds.has("d"), false, "unrelated node is excluded from neighborhood");
  assert.equal(focusA.edgeIds.has("e3"), false, "unrelated edge is excluded from neighborhood");

  // Verify display flags logic
  const displayNodes = nodes.map((n) => ({
    id: n.id,
    dimmed: !focusA.nodeIds.has(n.id),
    emphasized: n.id === "a",
  }));
  assert.deepEqual(
    displayNodes.map((n) => [n.id, n.emphasized, n.dimmed]),
    [
      ["a", true, false],
      ["b", false, false],
      ["c", false, false],
      ["d", false, true],
    ],
    "target node is emphasized, neighbors are not dimmed, unrelated node is dimmed",
  );
});

test("computeFocusId prioritizes hovered over selected and returns null when neither is active", () => {
  assert.equal(computeFocusId("node-hover", "node-sel"), "node-hover", "hover overrides selection for quick inspection");
  assert.equal(computeFocusId(null, "node-sel"), "node-sel", "selected node persists when no node is hovered");
  assert.equal(computeFocusId("node-hover", null), "node-hover", "hover works without selection");
  assert.equal(computeFocusId(null, null), null, "cleared selection and no hover yields null focus");
});

test("latestEdges filters out superseded edge revisions while keeping current facts", () => {
  const sampleGraph: CampaignGraph = {
    nodes: [
      { id: "n1", name: "Alice", type: "character", aliases: [], description: "", firstSeenSessionId: "s1", updatedAt: "" },
      { id: "n2", name: "Dagger", type: "item", aliases: [], description: "", firstSeenSessionId: "s1", updatedAt: "" },
    ],
    edges: [
      { id: "e1_v1", fromId: "n1", toId: "n2", type: "holds", description: "initial", sessionId: "s1", chunkId: "c1", createdAt: "" },
      { id: "e1_v2", fromId: "n1", toId: "n2", type: "owns", description: "upgraded", sessionId: "s2", chunkId: "c2", createdAt: "", supersedes: "e1_v1" },
      { id: "e2", fromId: "n1", toId: "n2", type: "found", description: "other fact", sessionId: "s2", chunkId: "c2", createdAt: "" },
    ],
  };

  const active = latestEdges(sampleGraph);
  assert.deepEqual(active.map((e) => e.id), ["e1_v2", "e2"], "superseded revision e1_v1 must be excluded");
});

test("buildElements enforces incidental filter, type hiding, and computes node degree", () => {
  const sampleGraph: CampaignGraph = {
    nodes: [
      { id: "n1", name: "ALICE_IN_CHAINS", type: "character", aliases: ["Ally"], description: "", firstSeenSessionId: "s1", updatedAt: "" },
      { id: "n2", name: "magic_ring", type: "item", aliases: [], description: "", firstSeenSessionId: "s1", updatedAt: "", incidental: true },
      { id: "n3", name: "Dark Cave", type: "place", aliases: [], description: "", firstSeenSessionId: "s1", updatedAt: "" },
    ],
    edges: [
      { id: "e1", fromId: "n1", toId: "n2", type: "wears", description: "", sessionId: "s1", chunkId: "c1", createdAt: "" },
      { id: "e2", fromId: "n1", toId: "n3", type: "entered", description: "", sessionId: "s1", chunkId: "c1", createdAt: "" },
    ],
  };

  // 1. Without incidental: n2 should be omitted, along with edge e1
  const withoutIncidental = buildElements(sampleGraph, new Set(), false);
  assert.deepEqual(withoutIncidental.nodes.map((n) => n.id), ["n1", "n3"], "incidental node is excluded when showIncidental=false");
  assert.deepEqual(withoutIncidental.flowEdges.map((e) => e.id), ["e2"], "incident edge to excluded node is dropped");
  assert.equal(withoutIncidental.nodes[0].data.label, "ALICE_IN_CHAINS");
  assert.equal(withoutIncidental.nodes[0].ariaLabel, "Alice In Chains (character)");
  assert.equal(withoutIncidental.nodes[0].data.degree, 1, "degree reflects only visible edges");

  // 2. With incidental: n2 is included
  const withIncidental = buildElements(sampleGraph, new Set(), true);
  assert.equal(withIncidental.nodes.length, 3);
  assert.equal(withIncidental.flowEdges.length, 2);
  const alice = withIncidental.nodes.find((n) => n.id === "n1")!;
  assert.equal(alice.data.degree, 2);

  // 3. Hidden types filter: hiding "place" removes n3 and edge e2
  const hiddenPlaces = buildElements(sampleGraph, new Set(["place"]), true);
  assert.deepEqual(hiddenPlaces.nodes.map((n) => n.id), ["n1", "n2"], "place node is hidden");
  assert.deepEqual(hiddenPlaces.flowEdges.map((e) => e.id), ["e1"], "edge to place is omitted");
});
