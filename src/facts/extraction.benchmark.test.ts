import { test } from "node:test";
import assert from "node:assert/strict";
import type { LLMProvider } from "../llm/provider.js";
import { reduceSessionFacts } from "./extraction.js";
import { CampaignGraphManager } from "./graph-manager.js";
import { getFactPrompts } from "./prompts.js";
import { testPool } from "../testing/test-db.js";
import { CampaignManager } from "../campaign/campaign-manager.js";
import { randomUUID } from "node:crypto";

/**
 * Synthetic reducer fixture: exercises schema parsing, edge normalization,
 * roster roles, aliases, provenance and graph persistence without provider calls.
 * Names, objects and descriptions are invented examples, not session records.
 */

const ROSTER = ["Борин Медный", "Искра Светлая", "Лира Звёздная"];

type NodeSpec = { tempName: string; type: string; name: string; aliases?: string[]; description?: string };
type EdgeSpec = { fromTempName: string; toTempName: string; type: string; chunkId: string; when?: "now" | "past"; certainty?: "stated" | "suspected"; description?: string };

// Synthetic entities cover every node kind and both character roles.
const BENCHMARK_NODES: NodeSpec[] = [
  { tempName: "borin", type: "character", name: "Борин Медный", aliases: ["Борин"] },
  { tempName: "iskra", type: "character", name: "Искра Светлая", aliases: ["Искра"] },
  { tempName: "lyra", type: "character", name: "Лира Звёздная", aliases: ["Лира"] },
  { tempName: "warden", type: "character", name: "Янтарный Страж", aliases: ["Warden Amber", "Amber Warden"] },
  { tempName: "keeper", type: "character", name: "Смотритель Маяка" },
  { tempName: "river_singer", type: "character", name: "Речной Певец" },
  { tempName: "rowan", type: "character", name: "Рован", aliases: ["Rowan"] },
  { tempName: "gray_courier", type: "character", name: "Курьер в сером плаще" },
  { tempName: "lantern_guild", type: "faction", name: "Гильдия Фонарей" },
  { tempName: "cartographers", type: "faction", name: "Картографы", aliases: ["Cartographers"] },
  { tempName: "compass_order", type: "faction", name: "Орден Компаса" },
  { tempName: "glass_serpent", type: "monster", name: "Стеклянный змей" },
  { tempName: "cloudhaven", type: "place", name: "Облачная Гавань" },
  { tempName: "warden_office", type: "place", name: "Кабинет Стража" },
  { tempName: "tavern", type: "place", name: "Таверна" },
  { tempName: "quietwood", type: "place", name: "Тихолесье" },
  { tempName: "moon_river", type: "place", name: "Река Лунная" },
  { tempName: "market_square", type: "place", name: "Торговая площадь" },
  { tempName: "blue_medallion", type: "item", name: "Синий медальон" },
  { tempName: "wind_bracelet", type: "item", name: "Браслет ветра" },
  { tempName: "shell_bag", type: "item", name: "Сумка с ракушками" },
  { tempName: "traveler_cloak", type: "item", name: "Плащ путешественника" },
  { tempName: "star_map", type: "item", name: "Карта звёздных троп" },
  { tempName: "lantern_festival", type: "event", name: "Праздник фонарей" },
  { tempName: "iskra_vision", type: "event", name: "Сон Искры о маяке" },
  { tempName: "lighthouse_quest", type: "quest", name: "Квест: найти пропавший маяк" },
];

// Synthetic relationships exercise recognized and unknown edge types.
const BENCHMARK_EDGES: EdgeSpec[] = [
  { fromTempName: "warden", toTempName: "warden_office", type: "owns", chunkId: "chunk-004" },
  { fromTempName: "warden_office", toTempName: "tavern", type: "located_in", chunkId: "chunk-003" },
  { fromTempName: "tavern", toTempName: "cloudhaven", type: "located_in", chunkId: "chunk-002" },
  { fromTempName: "warden_office", toTempName: "cloudhaven", type: "located_in", chunkId: "chunk-001" },
  { fromTempName: "borin", toTempName: "warden", type: "met", chunkId: "chunk-001" },
  { fromTempName: "iskra", toTempName: "warden", type: "met", chunkId: "chunk-001" },
  { fromTempName: "lyra", toTempName: "warden", type: "met", chunkId: "chunk-001" },
  { fromTempName: "warden", toTempName: "compass_order", type: "member_of", chunkId: "chunk-011" },
  { fromTempName: "lighthouse_quest", toTempName: "warden", type: "given_by", chunkId: "chunk-011" },
  { fromTempName: "lighthouse_quest", toTempName: "keeper", type: "given_by", chunkId: "chunk-011" },
  { fromTempName: "keeper", toTempName: "cartographers", type: "member_of", chunkId: "chunk-011" },
  { fromTempName: "keeper", toTempName: "warden", type: "allied_with", chunkId: "chunk-010" },
  { fromTempName: "borin", toTempName: "keeper", type: "met", chunkId: "chunk-010" },
  { fromTempName: "iskra", toTempName: "keeper", type: "met", chunkId: "chunk-010" },
  { fromTempName: "lyra", toTempName: "keeper", type: "met", chunkId: "chunk-010" },
  { fromTempName: "keeper", toTempName: "wind_bracelet", type: "gave", chunkId: "chunk-013" },
  { fromTempName: "iskra", toTempName: "wind_bracelet", type: "owns", chunkId: "chunk-013" },
  { fromTempName: "iskra", toTempName: "lantern_guild", type: "member_of", chunkId: "chunk-013", description: "apprentice" },
  { fromTempName: "iskra", toTempName: "blue_medallion", type: "owns", chunkId: "chunk-009", when: "past" },
  { fromTempName: "blue_medallion", toTempName: "glass_serpent", type: "knows_about", chunkId: "chunk-009" },
  { fromTempName: "iskra", toTempName: "glass_serpent", type: "met", chunkId: "chunk-009", when: "past" },
  { fromTempName: "keeper", toTempName: "iskra", type: "promised", chunkId: "chunk-013", description: "ask the Cartographers about the lighthouse" },
  { fromTempName: "iskra", toTempName: "cartographers", type: "offered_membership", chunkId: "chunk-013" }, // unknown type -> normalized to related_to
  { fromTempName: "rowan", toTempName: "borin", type: "fought", chunkId: "chunk-013", when: "past" },
  { fromTempName: "rowan", toTempName: "iskra", type: "fought", chunkId: "chunk-013", when: "past" },
  { fromTempName: "rowan", toTempName: "lyra", type: "fought", chunkId: "chunk-013", when: "past" },
  { fromTempName: "rowan", toTempName: "lantern_guild", type: "hired_by", chunkId: "chunk-013", certainty: "suspected" }, // unknown type -> related_to
  { fromTempName: "lantern_guild", toTempName: "quietwood", type: "stole_from", chunkId: "chunk-010" }, // unknown type -> related_to
  { fromTempName: "lantern_guild", toTempName: "cloudhaven", type: "operates_in", chunkId: "chunk-010" }, // unknown type -> related_to
  { fromTempName: "borin", toTempName: "river_singer", type: "carried", chunkId: "chunk-009" }, // unknown type -> related_to
  { fromTempName: "lyra", toTempName: "lantern_festival", type: "present_at", chunkId: "chunk-007", description: "lit the first lantern" },
  { fromTempName: "iskra", toTempName: "lantern_festival", type: "present_at", chunkId: "chunk-004", description: "sang the opening song" },
  { fromTempName: "borin", toTempName: "shell_bag", type: "owns", chunkId: "chunk-014" },
  { fromTempName: "gray_courier", toTempName: "traveler_cloak", type: "gave", chunkId: "chunk-012" },
  { fromTempName: "borin", toTempName: "lighthouse_quest", type: "pursues", chunkId: "chunk-012", description: "role: navigator" },
  { fromTempName: "iskra", toTempName: "lighthouse_quest", type: "pursues", chunkId: "chunk-012", description: "role: scout" },
  { fromTempName: "lyra", toTempName: "lighthouse_quest", type: "pursues", chunkId: "chunk-012", description: "role: scout" },
];

test("pipeline conveyor loses 0 of the 26 benchmark entities and 0 of the 37 benchmark edges when fed a perfect (hand-written, not live-model) reduce response — parsing, edge vocabulary, roles, aliases and graph write only (no paid calls)", async () => {
  const pool = await testPool();
  const campaign = new CampaignManager(pool, `/tmp/dnd-benchmark-${randomUUID()}`);
  const created = await campaign.createCampaign("Benchmark Eval Campaign");
  const manager = new CampaignGraphManager(pool);
  const { reducer } = getFactPrompts();

  const llm: LLMProvider = {
    async complete() {
      return JSON.stringify({
        nodes: BENCHMARK_NODES.map((n) => ({ tempName: n.tempName, matchedNodeId: null, type: n.type, name: n.name, aliases: n.aliases ?? [], description: n.description ?? "" })),
        edges: BENCHMARK_EDGES.map((e) => ({
          type: e.type,
          fromTempName: e.fromTempName,
          toTempName: e.toTempName,
          description: e.description ?? "",
          chunkId: e.chunkId,
          when: e.when ?? "now",
          certainty: e.certainty ?? "stated",
          supersedes: null,
        })),
      });
    },
  };

  // Map-step input doesn't affect the mocked reduce response's content —
  // it only has to be non-empty for reduceSessionFacts to call the LLM at
  // all — so it's a thin stand-in for "the map step, run with prompt v2,
  // already surfaced these facts" (§9's actual map-step correctness is a
  // separate, model-quality question, deliberately out of scope here).
  const proposals = BENCHMARK_NODES.map((n) => ({ chunkId: "chunk-001", name: n.name, type: n.type, description: n.description ?? "" }));
  const relations = BENCHMARK_EDGES.map((e) => ({ chunkId: e.chunkId, type: e.type, from: e.fromTempName, to: e.toTempName, description: e.description ?? "", when: e.when ?? "now" as const, certainty: e.certainty ?? "stated" as const }));

  const { nodes, edges, danglingEdgeCount, danglingRatio } = await reduceSessionFacts(
    llm, { nodes: [], edges: [] }, proposals, relations, "benchmark-session", reducer, undefined, manager, ROSTER, "ru",
  );
  await manager.merge(created.id, nodes, edges);

  assert.equal(danglingEdgeCount, 0, "every benchmark edge's endpoints were listed in nodes — none should be dropped as dangling");
  assert.ok(danglingRatio <= 0.1, `regression guard: dangling ratio ${(danglingRatio * 100).toFixed(1)}% exceeds the 10% tolerance on this golden benchmark`);
  assert.equal(nodes.length, BENCHMARK_NODES.length, `conveyor lost ${BENCHMARK_NODES.length - nodes.length} of ${BENCHMARK_NODES.length} benchmark entities`);
  assert.equal(edges.length, BENCHMARK_EDGES.length, `conveyor lost ${BENCHMARK_EDGES.length - edges.length} of ${BENCHMARK_EDGES.length} benchmark edges`);

  // Roles: the model never sets role (schema has no such field) — it must
  // be code-derived from the roster, per §3. Assert both directions.
  const byTemp = new Map(nodes.map((n, i) => [BENCHMARK_NODES[i].tempName, n] as const));
  for (const pcTemp of ["borin", "iskra", "lyra"]) {
    assert.equal(byTemp.get(pcTemp)?.role, "pc", `${pcTemp} must be role=pc (matches campaign roster)`);
  }
  for (const npcTemp of ["warden", "keeper", "river_singer", "rowan", "gray_courier"]) {
    assert.equal(byTemp.get(npcTemp)?.role, "npc", `${npcTemp} must be role=npc (not on the roster)`);
  }
  assert.equal(byTemp.get("lantern_guild")?.role, undefined, "role is only meaningful for type=character");

  // Aliases: coreference spellings from §2.1 must survive into the node,
  // not just the display name.
  assert.deepEqual(byTemp.get("warden")?.aliases, ["Warden Amber", "Amber Warden"]);

  // Edge vocabulary: an unrecognized model-proposed type (offered_membership,
  // hired_by, stole_from, operates_in, carried) must fold to related_to with
  // the original string preserved, never silently dropped or passed through raw.
  const edgeByEndpoints = (from: string, to: string) => edges.find((e) => e.fromId === byTemp.get(from)?.id && e.toId === byTemp.get(to)?.id);
  const foldedTypeEdges: [string, string, string][] = [
    ["iskra", "cartographers", "offered_membership"],
    ["rowan", "lantern_guild", "hired_by"],
    ["lantern_guild", "quietwood", "stole_from"],
    ["lantern_guild", "cloudhaven", "operates_in"],
    ["borin", "river_singer", "carried"],
  ];
  for (const [from, to, rawType] of foldedTypeEdges) {
    const e = edgeByEndpoints(from, to);
    assert.ok(e, `edge ${from}->${to} must exist`);
    assert.equal(e!.type, "related_to", `unrecognized type "${rawType}" must fold to related_to`);
    assert.match(e!.description, new RegExp(`\\[${rawType}\\]`), "the model's original type string must survive in the description");
  }

  // chunkId and when/certainty must round-trip (§1.5 finding: chunkId was
  // previously never set at all).
  const rowanFought = edgeByEndpoints("rowan", "borin");
  assert.equal(rowanFought?.chunkId, "chunk-013");
  assert.equal(rowanFought?.when, "past");
  const rowanHiredBy = edgeByEndpoints("rowan", "lantern_guild");
  assert.equal(rowanHiredBy?.certainty, "suspected");

  // Everything actually persisted, not just returned in-memory.
  const reloaded = await manager.load(created.id);
  assert.equal(reloaded.nodes.length, BENCHMARK_NODES.length);
  assert.equal(reloaded.edges.length, BENCHMARK_EDGES.length);
});
