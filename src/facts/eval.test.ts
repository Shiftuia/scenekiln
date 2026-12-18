import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateFacts, evaluateStageRecall, type GoldenSet } from "./eval.js";
import type { CampaignGraph, FactNode, FactEdge } from "./types.js";

const node = (id: string, name: string, aliases: string[] = []): FactNode => ({ id, name, aliases, type: "character", description: "", firstSeenSessionId: "s", updatedAt: "" });
const edge = (id: string, fromId: string, toId: string): FactEdge => ({ id, fromId, toId, type: "met", description: "", sessionId: "s", createdAt: "" });
const golden: GoldenSet = {
  nodes: [{ id: "P1", name: "Mira", aliases: ["Miri"] }, { id: "P2", name: "Tobin" }, { id: "P3", name: "Sela" }, { id: "P4", name: "Waterdeep" }, { id: "P5", name: "Rumour", confidence: "low" }],
  edges: [{ id: "E1", from: "@party", to: "P4", type: "met", importance: "core", cross_session: true }, { id: "E2", from: "P5", to: "P4", type: "met", importance: "nice", confidence: "low" }],
  not_nodes: [{ id: "X1", name: "Moonbeam / moonbeem" }],
};

test("evaluateFacts expands party, matches aliases, excludes low from recall, detects noise and duplicate identities", () => {
  const graph: CampaignGraph = { nodes: [node("a", "Miri"), node("b", "Tobin"), node("c", "Waterdeep"), node("d", "Mira"), node("e", "moonbeem")], edges: [edge("x", "a", "c"), edge("y", "b", "c")] };
  const result = evaluateFacts(graph, golden);
  assert.deepEqual(result.nodeRecall, { found: 3, total: 4 });
  assert.deepEqual(result.core, { found: 2, total: 3, missing: ["E1"] });
  assert.deepEqual(result.nice, { found: 0, total: 0, missing: [] });
  assert.deepEqual(result.noisyNodes, ["moonbeem"]);
  assert.deepEqual(result.duplicates, ["P1"]);
  assert.deepEqual(result.crossSession, { found: 2, total: 3, missing: ["E1"] });
});

test("evaluateStageRecall: loosened co-mention recall against a chunk's story/map mentions, expanding @party and ignoring relation type/direction", () => {
  const stageGolden: GoldenSet = {
    nodes: [{ id: "P1", name: "Mira" }, { id: "P2", name: "Tobin" }, { id: "P3", name: "Sela" }, { id: "P4", name: "Waterdeep" }],
    edges: [
      { id: "E1", from: "@party", to: "P4", type: "met", importance: "core", session: "10.09", chunk: 1 },
      { id: "E2", from: "P1", to: "P4", type: "met", importance: "core", session: "10.09", chunk: 2 },
      { id: "E3", from: "P2", to: "P4", type: "met", importance: "core", session: "10.09", chunk: 1, confidence: "low" },
      { id: "E4", from: "P1", to: "P4", type: "met", importance: "nice", session: "10.09", chunk: 1 },
    ],
    not_nodes: [],
  };
  const mentions = new Map([
    ["s1|chunk-001", ["Mira", "Waterdeep"]], // covers E1's P1 leg but not P2/P3
    ["s1|chunk-002", ["Mira", "Sela"]], // mentions P1 but not P4 — E2 still missing
  ]);
  const result = evaluateStageRecall(stageGolden, { "10.09": "s1" }, mentions);
  // total excludes E3 (low confidence) and E4 (nice, not core); E1 expands to 3 party legs.
  assert.equal(result.total, 4);
  assert.equal(result.found, 1);
  assert.deepEqual(result.missing.map((m) => m.id).sort(), ["E1", "E1", "E2"]);
});

test("evaluateStageRecall: a chunk with no recorded mentions (missing row, unparseable map response) scores as fully missed, not crashing", () => {
  const stageGolden: GoldenSet = {
    nodes: [{ id: "P1", name: "Mira" }, { id: "P4", name: "Waterdeep" }],
    edges: [{ id: "E1", from: "P1", to: "P4", type: "met", importance: "core", session: "10.09", chunk: 5 }],
    not_nodes: [],
  };
  const result = evaluateStageRecall(stageGolden, { "10.09": "s1" }, new Map());
  assert.deepEqual(result, { found: 0, total: 1, missing: [{ id: "E1", from: "P1", to: "P4", type: "met", session: "10.09", chunk: 5, quote: undefined }] });
});
