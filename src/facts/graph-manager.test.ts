import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { CampaignGraphManager } from "./graph-manager.js";
import { testPool } from "../testing/test-db.js";
import { CampaignManager } from "../campaign/campaign-manager.js";
import type { FactEdge, FactNode } from "./types.js";
import { GraphConflictError, GraphNodeHasEdgesError, GraphNotFoundError } from "./types.js";

async function withCampaign(fn: (manager: CampaignGraphManager, campaignId: string, pool: Awaited<ReturnType<typeof testPool>>) => Promise<void>) {
  const pool = await testPool();
  const campaign = new CampaignManager(pool, `/tmp/dnd-graph-${randomUUID()}`);
  const created = await campaign.createCampaign("Graph Test Campaign");
  const manager = new CampaignGraphManager(pool);
  await fn(manager, created.id, pool);
}

function node(overrides: Partial<FactNode> = {}): FactNode {
  return {
    id: randomUUID(),
    type: "character",
    name: "Mira",
    aliases: ["he"],
    description: "A warrior",
    firstSeenSessionId: "s1",
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

function edge(fromId: string, toId: string, overrides: Partial<FactEdge> = {}): FactEdge {
  return {
    id: randomUUID(),
    type: "owns",
    fromId,
    toId,
    description: "Mira owns a sword",
    sessionId: "s1",
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

test("review confirms low facts, rejects edges with an audit event, and blocks repeat merges", async () => {
  await withCampaign(async (manager, campaignId, pool) => {
    const a = node({ name: "A", confidence: "low" });
    const b = node({ name: "B" });
    const relation = edge(a.id, b.id, { certainty: "low" });
    await manager.merge(campaignId, [a, b], [relation]);
    assert.equal((await manager.load(campaignId)).nodes.find((n) => n.id === a.id)?.confidence, "low");
    await manager.review(campaignId, "node", [a.id], "confirmed");
    await manager.review(campaignId, "edge", [relation.id], "rejected");
    const graph = await manager.load(campaignId);
    assert.equal(graph.nodes.find((n) => n.id === a.id)?.reviewStatus, "confirmed");
    assert.equal(graph.nodes.find((n) => n.id === a.id)?.confidence, "high");
    assert.equal(graph.edges.length, 0);
    const stored = await pool.query(`SELECT review_status, deleted_at FROM fact_edges WHERE id = $1`, [relation.id]);
    assert.equal(stored.rows[0].review_status, "rejected");
    assert.ok(stored.rows[0].deleted_at);
    const events = await pool.query(`SELECT action FROM fact_change_events WHERE fact_id = $1 ORDER BY id DESC LIMIT 1`, [relation.id]);
    assert.equal(events.rows[0].action, "deleted");
    await manager.merge(campaignId, [], [edge(a.id, b.id, { certainty: "low", sessionId: "s2" })]);
    assert.equal((await manager.load(campaignId)).edges.length, 0);
  });
});

test("rejected node remains a tombstone and is not recreated by a later session", async () => {
  await withCampaign(async (manager, campaignId) => {
    const original = node({ name: "False character", confidence: "low" });
    await manager.merge(campaignId, [original], []);
    await manager.review(campaignId, "node", [original.id], "rejected");
    await manager.merge(campaignId, [node({ name: "False character", firstSeenSessionId: "s2" })], []);
    assert.equal((await manager.load(campaignId)).nodes.length, 0);
    assert.deepEqual((await manager.rejectedFacts(campaignId)).nodes, ["False character [character]"]);
  });
});

test("load returns an empty graph for a campaign with no facts yet", async () => {
  await withCampaign(async (manager, campaignId) => {
    const graph = await manager.load(campaignId);
    assert.deepEqual(graph, { nodes: [], edges: [] });
  });
});

test("merge appends nodes/edges and persists them to Postgres", async () => {
  await withCampaign(async (manager, campaignId) => {
    const n1 = node();
    const n2 = node({ name: "Sword" });
    await manager.merge(campaignId, [n1], []);
    const afterFirst = await manager.merge(campaignId, [n2], [edge(n1.id, n2.id)]);

    assert.equal(afterFirst.nodes.length, 2);
    assert.equal(afterFirst.edges.length, 1);

    const reloaded = await manager.load(campaignId);
    assert.equal(reloaded.nodes.length, 2);
    assert.equal(reloaded.edges.length, 1);
  });
});

test("a superseding edge is appended, never overwriting the original edge in place", async () => {
  await withCampaign(async (manager, campaignId) => {
    const n1 = node();
    const n2 = node({ name: "Sword" });
    const original = edge(n1.id, n2.id);
    await manager.merge(campaignId, [n1, n2], [original]);
    const superseding = edge(n1.id, n2.id, { description: "Mira lost the sword", supersedes: original.id, sessionId: "s2" });
    const graph = await manager.merge(campaignId, [], [superseding]);

    assert.equal(graph.edges.length, 2);
    const originalRow = graph.edges.find((e) => e.id === original.id);
    assert.ok(originalRow, "original edge must still be present, not overwritten");
    assert.equal(originalRow?.description, "Mira owns a sword");
    assert.equal(graph.edges.find((e) => e.id === superseding.id)?.supersedes, original.id);
  });
});

test("merge collapses a repeat of the same (from, to, type) edge across separate merge calls into one row, merging descriptions instead of duplicating", async () => {
  await withCampaign(async (manager, campaignId) => {
    const n1 = node({ name: "Mira" });
    const n2 = node({ name: "Greywater Harbor", type: "place" });
    const first = edge(n1.id, n2.id, { type: "present_at", description: "Mira was in the harbor", sessionId: "s1" });
    await manager.merge(campaignId, [n1, n2], [first]);

    // A later reduce batch (different chunk, different reduce call) proposes the same fact again.
    const repeat = edge(n1.id, n2.id, { type: "present_at", description: "Mira was back in the harbor with the party", sessionId: "s1" });
    const graph = await manager.merge(campaignId, [], [repeat]);

    const presentAtEdges = graph.edges.filter((e) => e.type === "present_at" && e.fromId === n1.id && e.toId === n2.id);
    assert.equal(presentAtEdges.length, 1, "must collapse to one live edge, not two");
    assert.equal(presentAtEdges[0].id, first.id, "the earliest row survives");
    assert.match(presentAtEdges[0].description, /Mira was in the harbor/);
    assert.match(presentAtEdges[0].description, /Mira was back in the harbor with the party/);
  });
});

test("merge does not dedupe a 'past' edge or a superseding edge against a live 'now' edge with the same (from, to, type)", async () => {
  await withCampaign(async (manager, campaignId) => {
    const n1 = node();
    const n2 = node({ name: "Sword" });
    const now1 = edge(n1.id, n2.id, { sessionId: "s1" });
    await manager.merge(campaignId, [n1, n2], [now1]);

    const past = edge(n1.id, n2.id, { description: "Mira once owned a sword", when: "past", sessionId: "s2" });
    const superseding = edge(n1.id, n2.id, { description: "Mira lost the sword", supersedes: now1.id, sessionId: "s2" });
    const graph = await manager.merge(campaignId, [], [past, superseding]);

    const ownsEdges = graph.edges.filter((e) => e.type === "owns" && e.fromId === n1.id && e.toId === n2.id);
    assert.equal(ownsEdges.length, 3, "past and superseding edges are distinct facts, not duplicates");
  });
});

test("concurrent merges for the same campaign don't clobber each other", async () => {
  await withCampaign(async (manager, campaignId) => {
    const nodes = [node({ name: "a" }), node({ name: "b" }), node({ name: "c" })];
    await Promise.all(nodes.map((n) => manager.merge(campaignId, [n], [])));
    const graph = await manager.load(campaignId);
    assert.equal(graph.nodes.length, 3);
    assert.deepEqual(new Set(graph.nodes.map((n) => n.id)), new Set(nodes.map((n) => n.id)));
  });
});

test("createNode adds a human_added node with version 1, visible in load()", async () => {
  await withCampaign(async (manager, campaignId) => {
    const created = await manager.createNode(campaignId, { name: "Tobin", type: "character", description: "a bard" });
    assert.equal(created.origin, "human_added");
    assert.equal(created.version, 1);
    const graph = await manager.load(campaignId);
    assert.equal(graph.nodes.length, 1);
    assert.equal(graph.nodes[0].id, created.id);
  });
});

test("updateNode corrects the same row in place (name/description/type), bumping version and origin", async () => {
  await withCampaign(async (manager, campaignId) => {
    const created = await manager.createNode(campaignId, { name: "Tobin", type: "character", description: "a bard" });
    const updated = await manager.updateNode(campaignId, created.id, { description: "a bard and a rogue" });
    assert.equal(updated.id, created.id, "same row, not a new one");
    assert.equal(updated.description, "a bard and a rogue");
    assert.equal(updated.version, 2);
    assert.equal(updated.origin, "human_edited");

    const graph = await manager.load(campaignId);
    assert.equal(graph.nodes.length, 1, "must not fork a second node");
  });
});

test("updateNode rejects a stale expectedVersion with GraphConflictError instead of silently overwriting", async () => {
  await withCampaign(async (manager, campaignId) => {
    const created = await manager.createNode(campaignId, { name: "Tobin", type: "character", description: "a bard" });
    await manager.updateNode(campaignId, created.id, { description: "changed by someone else" });
    await assert.rejects(
      () => manager.updateNode(campaignId, created.id, { description: "my stale edit" }, created.version),
      GraphConflictError,
    );
  });
});

test("updateNode/updateEdge on an unknown id throws GraphNotFoundError", async () => {
  await withCampaign(async (manager, campaignId) => {
    await assert.rejects(() => manager.updateNode(campaignId, randomUUID(), { description: "x" }), GraphNotFoundError);
    await assert.rejects(() => manager.updateEdge(campaignId, randomUUID(), { description: "x" }), GraphNotFoundError);
  });
});

test("deleteNode without cascade refuses to delete a node with live edges", async () => {
  await withCampaign(async (manager, campaignId) => {
    const a = await manager.createNode(campaignId, { name: "a", type: "character", description: "" });
    const b = await manager.createNode(campaignId, { name: "b", type: "item", description: "" });
    await manager.createEdge(campaignId, { fromId: a.id, toId: b.id, type: "owns", description: "" });
    await assert.rejects(() => manager.deleteNode(campaignId, a.id), GraphNodeHasEdgesError);
    const graph = await manager.load(campaignId);
    assert.equal(graph.nodes.length, 2, "node must not be deleted on refusal");
  });
});

test("deleteNode with cascade soft-deletes the node and its edges, never orphaning one", async () => {
  await withCampaign(async (manager, campaignId) => {
    const a = await manager.createNode(campaignId, { name: "a", type: "character", description: "" });
    const b = await manager.createNode(campaignId, { name: "b", type: "item", description: "" });
    await manager.createEdge(campaignId, { fromId: a.id, toId: b.id, type: "owns", description: "" });
    await manager.deleteNode(campaignId, a.id, { cascade: true });

    const graph = await manager.load(campaignId);
    assert.equal(graph.nodes.length, 1, "only the deleted node is gone");
    assert.equal(graph.edges.length, 0, "the connected edge must be gone too, not orphaned");
  });
});

test("deleteEdge soft-deletes without touching the endpoint nodes", async () => {
  await withCampaign(async (manager, campaignId) => {
    const a = await manager.createNode(campaignId, { name: "a", type: "character", description: "" });
    const b = await manager.createNode(campaignId, { name: "b", type: "item", description: "" });
    const edge = await manager.createEdge(campaignId, { fromId: a.id, toId: b.id, type: "owns", description: "" });
    await manager.deleteEdge(campaignId, edge.id);

    const graph = await manager.load(campaignId);
    assert.equal(graph.nodes.length, 2);
    assert.equal(graph.edges.length, 0);
  });
});

test("createEdge rejects an endpoint that doesn't exist (or is already deleted)", async () => {
  await withCampaign(async (manager, campaignId) => {
    const a = await manager.createNode(campaignId, { name: "a", type: "character", description: "" });
    await assert.rejects(() => manager.createEdge(campaignId, { fromId: a.id, toId: randomUUID(), type: "owns", description: "" }), GraphNotFoundError);
  });
});

test("fact change journal records model/session provenance, manual edits honestly, and soft deletes without losing history", async () => {
  await withCampaign(async (manager, campaignId, pool) => {
    const modelNode = node({ firstSeenSessionId: "session-1" });
    const target = node({ name: "Sword", firstSeenSessionId: "session-1" });
    const modelEdge = edge(modelNode.id, target.id, { sessionId: "session-1" });
    await manager.merge(campaignId, [modelNode, target], [modelEdge]);
    await manager.updateNode(campaignId, modelNode.id, { description: "corrected" }, undefined, "session-2");
    await manager.deleteEdge(campaignId, modelEdge.id, "session-2");

    const events = await pool.query<{ fact_kind: string; fact_id: string; action: string; actor: string; session_id: string | null }>(
      `SELECT fact_kind, fact_id, action, actor, session_id FROM fact_change_events
       WHERE campaign_id = $1 ORDER BY id`,
      [campaignId],
    );
    assert.deepEqual(events.rows.filter((event) => event.fact_id === modelNode.id), [
      { fact_kind: "node", fact_id: modelNode.id, action: "created", actor: "model", session_id: "session-1" },
      { fact_kind: "node", fact_id: modelNode.id, action: "updated", actor: "human", session_id: "session-2" },
    ]);
    assert.deepEqual(events.rows.filter((event) => event.fact_id === modelEdge.id), [
      { fact_kind: "edge", fact_id: modelEdge.id, action: "created", actor: "model", session_id: "session-1" },
      { fact_kind: "edge", fact_id: modelEdge.id, action: "deleted", actor: "human", session_id: "session-2" },
    ]);

    const graph = await manager.load(campaignId);
    assert.equal(graph.nodes.find((n) => n.id === modelNode.id)?.lastChange?.sessionId, "session-2");
    assert.equal(graph.nodes.find((n) => n.id === modelNode.id)?.lastChange?.actor, "human");
    assert.equal(graph.edges.some((edge) => edge.id === modelEdge.id), false);
  });
});

test("role, faction/quest node types, and edge when/certainty round-trip through merge and load", async () => {
  await withCampaign(async (manager, campaignId) => {
    const pc = node({ name: "Mira", role: "pc" });
    const npc = node({ name: "Old Harl", role: "npc" });
    const faction = node({ name: "The Ashen Order", type: "faction", role: undefined });
    const quest = node({ name: "Reclaim the Vault", type: "quest", role: undefined });
    const recountedEdge = edge(npc.id, pc.id, { type: "attacked", when: "past", certainty: "stated", description: "Rowan's earlier attack" });
    const suspectedEdge = edge(pc.id, faction.id, { type: "suspects", when: "now", certainty: "suspected", description: "Mira suspects the Order hired the attacker" });

    await manager.merge(campaignId, [pc, npc, faction, quest], [recountedEdge, suspectedEdge]);
    const graph = await manager.load(campaignId);

    assert.equal(graph.nodes.find((n) => n.id === pc.id)?.role, "pc");
    assert.equal(graph.nodes.find((n) => n.id === npc.id)?.role, "npc");
    assert.equal(graph.nodes.find((n) => n.id === faction.id)?.type, "faction");
    assert.equal(graph.nodes.find((n) => n.id === quest.id)?.type, "quest");
    assert.equal(graph.edges.find((e) => e.id === recountedEdge.id)?.when, "past");
    assert.equal(graph.edges.find((e) => e.id === suspectedEdge.id)?.certainty, "medium");

    const preExisting = await manager.createEdge(campaignId, { fromId: pc.id, toId: npc.id, type: "knows", description: "" });
    assert.equal(preExisting.when, undefined, "createEdge without when/certainty leaves them unset, not defaulted to a wrong value");
  });
});

test("migration 0030 backfills role on pre-existing character nodes (created before the role column existed), matching the same ё/е-folded roster rule reduceSessionFacts uses", async () => {
  await withCampaign(async (manager, campaignId, pool) => {
    // Simulate a pre-0025 node: inserted directly, role left NULL, as any
    // character node extracted before af74aa8 would read today.
    const rosterMatch = node({ name: "Звёздный", role: undefined }); // ё in the node, е in the roster below
    const stranger = node({ name: "Old Harl", role: undefined });
    await manager.merge(campaignId, [rosterMatch, stranger], []);
    await pool.query(`UPDATE fact_nodes SET role = NULL WHERE campaign_id = $1`, [campaignId]);
    await pool.query(`INSERT INTO characters (campaign_id, data) VALUES ($1, $2)`, [campaignId, JSON.stringify({ name: "Звездный" })]);

    // Re-run the backfill statements from migrations/0030_fact_node_role_backfill.sql
    // directly (the template DB already ran every migration once at
    // creation time, before this test's rows existed) to prove the SQL
    // itself, not just that the column exists.
    await pool.query(`
      UPDATE fact_nodes fn SET role = 'pc'
      WHERE fn.type = 'character' AND fn.role IS NULL AND fn.deleted_at IS NULL
        AND EXISTS (
          SELECT 1 FROM characters c
          WHERE c.campaign_id = fn.campaign_id
            AND lower(translate(c.data->>'name', 'ё', 'е')) = ANY (
              SELECT lower(translate(x, 'ё', 'е'))
              FROM jsonb_array_elements_text(fn.aliases || to_jsonb(ARRAY[fn.name])) AS x
            )
        )`);
    await pool.query(`UPDATE fact_nodes SET role = 'npc' WHERE type = 'character' AND role IS NULL AND deleted_at IS NULL`);

    const graph = await manager.load(campaignId);
    assert.equal(graph.nodes.find((n) => n.id === rosterMatch.id)?.role, "pc", "ё/е folding must match the roster despite the character-only ё");
    assert.equal(graph.nodes.find((n) => n.id === stranger.id)?.role, "npc");
  });
});

async function softDeleteSession(pool: Awaited<ReturnType<typeof testPool>>, campaignId: string, slug: string) {
  await pool.query(
    `INSERT INTO game_sessions (campaign_id, slug, chunk_duration_seconds, deleted_at, deleted_by) VALUES ($1, $2, 60, now(), 'test')`,
    [campaignId, slug],
  );
}

test("load() hides a trashed session's own contribution but keeps what another session built on top of it", async () => {
  await withCampaign(async (manager, campaignId, pool) => {
    const soleOwner = node({ name: "Mira", firstSeenSessionId: "s1" });
    const item = node({ name: "Sword", firstSeenSessionId: "s1" });
    await manager.merge(campaignId, [soleOwner, item], [edge(soleOwner.id, item.id, { sessionId: "s1" })]);
    // s2 adds an edge onto s1's node — that node must survive s1's trashing.
    const s2Edge = edge(soleOwner.id, item.id, { sessionId: "s2", type: "cherishes" });
    await manager.merge(campaignId, [], [s2Edge]);

    await softDeleteSession(pool, campaignId, "s1");
    const graph = await manager.load(campaignId);

    assert.equal(graph.nodes.some((n) => n.id === soleOwner.id), true, "node kept: s2 still references it");
    assert.equal(graph.edges.some((e) => e.id === s2Edge.id), true, "s2's own edge stays live");
    assert.equal(graph.edges.length, 1, "s1's model edge is hidden while trashed");
  });
});

test("load() hides a node no other live session touched, restores an edit s1 made once s1 is trashed", async () => {
  await withCampaign(async (manager, campaignId, pool) => {
    const orphan = node({ name: "Lone NPC", firstSeenSessionId: "s1" });
    await manager.merge(campaignId, [orphan], []);
    const other = node({ name: "Tobin", firstSeenSessionId: "s0" });
    await manager.merge(campaignId, [other], []);
    await manager.updateNode(campaignId, other.id, { description: "edited during s1" }, undefined, "s1");

    await softDeleteSession(pool, campaignId, "s1");
    const graph = await manager.load(campaignId);

    assert.equal(graph.nodes.some((n) => n.id === orphan.id), false, "untouched-since node fully hidden while trashed");
    assert.equal(graph.nodes.find((n) => n.id === other.id)?.description, "A warrior", "s1's edit reverted to its recorded before-state while trashed");
  });
});

test("previewSessionRemoval reports counts without mutating anything", async () => {
  await withCampaign(async (manager, campaignId) => {
    const a = node({ name: "a", firstSeenSessionId: "s1" });
    const b = node({ name: "b", firstSeenSessionId: "s1" });
    await manager.merge(campaignId, [a, b], [edge(a.id, b.id, { sessionId: "s1" })]);
    const shared = node({ name: "shared", firstSeenSessionId: "s1" });
    await manager.merge(campaignId, [shared], []);
    await manager.merge(campaignId, [], [edge(shared.id, a.id, { sessionId: "s2" })]);

    const preview = await manager.previewSessionRemoval(campaignId, "s1");
    assert.equal(preview.nodesRemoved, 2, "a and b have no other referrer");
    assert.equal(preview.nodesRetained, 1, "shared stays because s2 built on it");
    assert.equal(preview.edgesRemoved, 1);

    const graphAfter = await manager.load(campaignId);
    assert.equal(graphAfter.nodes.length, 3, "preview must not have mutated any row");
  });
});

test("purgeSessionContributions permanently removes a trashed session's exclusive facts and reverts its edits, recording a restored event", async () => {
  await withCampaign(async (manager, campaignId, pool) => {
    const orphan = node({ name: "Lone NPC", firstSeenSessionId: "s1" });
    const other = node({ name: "Tobin", firstSeenSessionId: "s0" });
    await manager.merge(campaignId, [orphan, other], []);
    await manager.updateNode(campaignId, other.id, { description: "edited during s1" }, undefined, "s1");

    await manager.purgeSessionContributions(campaignId, "s1");

    const graph = await manager.load(campaignId);
    assert.equal(graph.nodes.some((n) => n.id === orphan.id), false, "purged for good");
    assert.equal(graph.nodes.find((n) => n.id === other.id)?.description, "A warrior", "edit reverted");

    const restored = await pool.query<{ action: string }>(
      `SELECT action FROM fact_change_events WHERE campaign_id = $1 AND fact_id = $2 ORDER BY id DESC LIMIT 1`,
      [campaignId, other.id],
    );
    assert.equal(restored.rows[0].action, "restored");

    // Un-trashing s1 (soft-delete undo before the sweep) no longer brings
    // orphan back — purge is one-way, unlike load()'s live hide.
    const stillGone = await manager.load(campaignId);
    assert.equal(stillGone.nodes.some((n) => n.id === orphan.id), false);
  });
});

test("purgeSessionContributions reverts an edge that a later session's merge appended its description onto, keeping the edge's type (not NULL) — regression for the bug where the dedup-merge path's before snapshot dropped type", async () => {
  await withCampaign(async (manager, campaignId, _pool) => {
    const a = node({ name: "Mira", firstSeenSessionId: "s0" });
    const b = node({ name: "Sword", firstSeenSessionId: "s0" });
    await manager.merge(campaignId, [a, b], []);
    const e = edge(a.id, b.id, { type: "owns", description: "original", sessionId: "s0" });
    await manager.merge(campaignId, [], [e]);
    // s1's merge dedups against the same (from,to,type) edge and appends to its description —
    // this used to record a `before` with description only, dropping `type`.
    await manager.merge(campaignId, [], [edge(a.id, b.id, { type: "owns", description: "appended by s1", sessionId: "s1" })]);

    await manager.purgeSessionContributions(campaignId, "s1");

    const graph = await manager.load(campaignId);
    const reverted = graph.edges.find((edg) => edg.id === e.id);
    assert.equal(reverted?.description, "original", "s1's appended description reverted");
    assert.equal(reverted?.type, "owns", "type survives the revert instead of being nulled out");
  });
});

test("load() returns the same graph (nodes, edges, lastChange) whether it takes the full-history path (something trashed) or the DISTINCT ON fast path (nothing trashed), for the same underlying facts", async () => {
  await withCampaign(async (manager, campaignId, pool) => {
    const a = await manager.createNode(campaignId, { name: "a", type: "character", description: "first" });
    await manager.updateNode(campaignId, a.id, { description: "second" });
    const withUpdate = await manager.updateNode(campaignId, a.id, { description: "third" });
    const b = await manager.createNode(campaignId, { name: "b", type: "item", description: "" });
    await manager.createEdge(campaignId, { fromId: a.id, toId: b.id, type: "owns", description: "" });

    const noTrash = await manager.load(campaignId);
    assert.equal(noTrash.nodes.find((n) => n.id === a.id)?.description, withUpdate.description);
    assert.equal(noTrash.nodes.find((n) => n.id === a.id)?.lastChange?.action, "updated");

    // Force load() onto the full-history path by trashing an unrelated session, then compare.
    await softDeleteSession(pool, campaignId, "unrelated-session");
    const withTrash = await manager.load(campaignId);

    assert.deepEqual(
      withTrash.nodes.map((n) => ({ id: n.id, description: n.description, lastChange: n.lastChange })),
      noTrash.nodes.map((n) => ({ id: n.id, description: n.description, lastChange: n.lastChange })),
      "the two query paths must agree on every fact's current state",
    );
    assert.deepEqual(
      withTrash.edges.map((e) => ({ id: e.id, description: e.description, lastChange: e.lastChange })),
      noTrash.edges.map((e) => ({ id: e.id, description: e.description, lastChange: e.lastChange })),
    );
  });
});
