import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateFacts, evaluateStageRecall, type GoldenSet } from "./eval.js";
import type { CampaignGraph, FactNode, FactEdge } from "./types.js";

const node = (id: string, name: string, aliases: string[] = []): FactNode => ({ id, name, aliases, type: "character", description: "", firstSeenSessionId: "s", updatedAt: "" });
const edge = (id: string, fromId: string, toId: string): FactEdge => ({ id, fromId, toId, type: "met", description: "", sessionId: "s", createdAt: "" });
const golden: GoldenSet = {
  nodes: [{ id: "У1", name: "Борин", aliases: ["Тор"] }, { id: "У2", name: "Искра" }, { id: "У3", name: "Лира" }, { id: "У4", name: "Waterdeep" }, { id: "У5", name: "Rumour", confidence: "low" }],
  edges: [{ id: "С1", from: "@party", to: "У4", type: "met", importance: "core", cross_session: true }, { id: "С2", from: "У5", to: "У4", type: "met", importance: "nice", confidence: "low" }],
  not_nodes: [{ id: "Н1", name: "Moonbeam / мунбим" }],
};

test("evaluateFacts expands party, matches aliases, excludes low from recall, detects noise and duplicate identities", () => {
  const graph: CampaignGraph = { nodes: [node("a", "Тор"), node("b", "Искра"), node("c", "Waterdeep"), node("d", "Борин"), node("e", "мунбим")], edges: [edge("x", "a", "c"), edge("y", "b", "c")] };
  const result = evaluateFacts(graph, golden);
  assert.deepEqual(result.nodeRecall, { found: 3, total: 4 });
  assert.deepEqual(result.core, { found: 2, total: 3, missing: ["С1"] });
  assert.deepEqual(result.nice, { found: 0, total: 0, missing: [] });
  assert.deepEqual(result.noisyNodes, ["мунбим"]);
  assert.deepEqual(result.duplicates, ["У1"]);
  assert.deepEqual(result.crossSession, { found: 2, total: 3, missing: ["С1"] });
});

test("evaluateStageRecall: loosened co-mention recall against a chunk's story/map mentions, expanding @party and ignoring relation type/direction", () => {
  const stageGolden: GoldenSet = {
    nodes: [{ id: "У1", name: "Борин" }, { id: "У2", name: "Искра" }, { id: "У3", name: "Лира" }, { id: "У4", name: "Waterdeep" }],
    edges: [
      { id: "С1", from: "@party", to: "У4", type: "met", importance: "core", session: "10.09", chunk: 1 },
      { id: "С2", from: "У1", to: "У4", type: "met", importance: "core", session: "10.09", chunk: 2 },
      { id: "С3", from: "У2", to: "У4", type: "met", importance: "core", session: "10.09", chunk: 1, confidence: "low" },
      { id: "С4", from: "У1", to: "У4", type: "met", importance: "nice", session: "10.09", chunk: 1 },
    ],
    not_nodes: [],
  };
  const mentions = new Map([
    ["s1|chunk-001", ["Борин", "Waterdeep"]], // covers С1's У1 leg but not У2/У3
    ["s1|chunk-002", ["Борин", "Лира"]], // mentions У1 but not У4 — С2 still missing
  ]);
  const result = evaluateStageRecall(stageGolden, { "10.09": "s1" }, mentions);
  // total excludes С3 (low confidence) and С4 (nice, not core); С1 expands to 3 party legs.
  assert.equal(result.total, 4);
  assert.equal(result.found, 1);
  assert.deepEqual(result.missing.map((m) => m.id).sort(), ["С1", "С1", "С2"]);
});

test("evaluateStageRecall: a chunk with no recorded mentions (missing row, unparseable map response) scores as fully missed, not crashing", () => {
  const stageGolden: GoldenSet = {
    nodes: [{ id: "У1", name: "Борин" }, { id: "У4", name: "Waterdeep" }],
    edges: [{ id: "С1", from: "У1", to: "У4", type: "met", importance: "core", session: "10.09", chunk: 5 }],
    not_nodes: [],
  };
  const result = evaluateStageRecall(stageGolden, { "10.09": "s1" }, new Map());
  assert.deepEqual(result, { found: 0, total: 1, missing: [{ id: "С1", from: "У1", to: "У4", type: "met", session: "10.09", chunk: 5, quote: undefined }] });
});
