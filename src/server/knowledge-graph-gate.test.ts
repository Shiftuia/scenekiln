import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { once } from "node:events";
import { createServer } from "./server.js";
import { CampaignManager } from "../campaign/campaign-manager.js";
import { CampaignGraphManager } from "../facts/graph-manager.js";
import { testPool } from "../testing/test-db.js";
import type { ServerDeps } from "./server.js";
import type { GlobalSettings } from "../types.js";

test("requireKnowledgeGraph: when graph is off (knowledgeGraphEnabled=false), all graph routes return 409 and /graph/ask creates no ledger records", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-graph-gate-off-"));
  const pool = await testPool();
  const campaign = new CampaignManager(pool, dir);
  const created = await campaign.createCampaign("Gated Campaign");
  const graph = new CampaignGraphManager(pool);

  let askCalled = false;
  let journeyCalled = false;
  let journeyEnabled = false;
  const app = createServer({
    campaign,
    campaignsDir: dir,
    publicDir: path.resolve("public"),
    pool,
    getSettings: () => ({ knowledgeGraphEnabled: false, journeyEnabled } as GlobalSettings),
    getCampaignGraph: async (campaignId: string) => graph.load(campaignId),
    getCampaignJourney: async () => { journeyCalled = true; return { stops: [], legs: [] }; },
    askCampaignGraph: async () => {
      askCalled = true;
      return { answer: "should not be called", costUsd: 0.01 };
    },
    graph,
    createGraphNode: async (campaignId: string, input: never) => graph.createNode(campaignId, input),
    updateGraphNode: async (campaignId: string, nodeId: string, patch: never, version?: number) => graph.updateNode(campaignId, nodeId, patch, version),
    deleteGraphNode: async (campaignId: string, nodeId: string, cascade: boolean) => graph.deleteNode(campaignId, nodeId, { cascade }),
    createGraphEdge: async (campaignId: string, input: never) => graph.createEdge(campaignId, input),
    updateGraphEdge: async (campaignId: string, edgeId: string, patch: never, version?: number) => graph.updateEdge(campaignId, edgeId, patch, version),
    deleteGraphEdge: async (campaignId: string, edgeId: string) => graph.deleteEdge(campaignId, edgeId),
  } as unknown as ServerDeps);

  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}/api/campaigns/${created.id}`;

    // 1. POST /graph/ask
    const askRes = await fetch(`${base}/graph/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: "Who is the king?" }),
    });
    assert.equal(askRes.status, 409);
    assert.deepEqual(await askRes.json(), { error: "knowledge_graph_disabled" });
    assert.equal(askCalled, false, "askCampaignGraph must not be reached when graph is off");

    // Verify no generation costs written and no active reservations
    const costRows = await pool.query("SELECT * FROM generation_costs WHERE campaign_id = $1", [created.id]);
    assert.equal(costRows.rowCount, 0, "no generation_costs records must be created when graph is off");
    const reserveRows = await pool.query("SELECT * FROM spend_reservations");
    assert.equal(reserveRows.rowCount, 0, "no spend reservations must be held when graph is off");

    // 2. GET /graph
    const getGraphRes = await fetch(`${base}/graph`);
    assert.equal(getGraphRes.status, 409);
    assert.deepEqual(await getGraphRes.json(), { error: "knowledge_graph_disabled" });

    // 3. POST /graph/review
    const reviewRes = await fetch(`${base}/graph/review`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "node", ids: ["00000000-0000-0000-0000-000000000001"], decision: "confirmed" }),
    });
    assert.equal(reviewRes.status, 409);
    assert.deepEqual(await reviewRes.json(), { error: "knowledge_graph_disabled" });

    // 4. POST /graph/nodes
    const createNodeRes = await fetch(`${base}/graph/nodes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Tavern", type: "place", description: "" }),
    });
    assert.equal(createNodeRes.status, 409);
    assert.deepEqual(await createNodeRes.json(), { error: "knowledge_graph_disabled" });

    // 5. PATCH /graph/nodes/:nodeId
    const patchNodeRes = await fetch(`${base}/graph/nodes/00000000-0000-0000-0000-000000000001`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Renamed Tavern" }),
    });
    assert.equal(patchNodeRes.status, 409);
    assert.deepEqual(await patchNodeRes.json(), { error: "knowledge_graph_disabled" });

    // 6. DELETE /graph/nodes/:nodeId
    const deleteNodeRes = await fetch(`${base}/graph/nodes/00000000-0000-0000-0000-000000000001`, {
      method: "DELETE",
    });
    assert.equal(deleteNodeRes.status, 409);
    assert.deepEqual(await deleteNodeRes.json(), { error: "knowledge_graph_disabled" });

    // 7. POST /graph/edges
    const createEdgeRes = await fetch(`${base}/graph/edges`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fromId: "00000000-0000-0000-0000-000000000001", toId: "00000000-0000-0000-0000-000000000002", type: "knows", description: "" }),
    });
    assert.equal(createEdgeRes.status, 409);
    assert.deepEqual(await createEdgeRes.json(), { error: "knowledge_graph_disabled" });

    // 8. PATCH /graph/edges/:edgeId
    const patchEdgeRes = await fetch(`${base}/graph/edges/00000000-0000-0000-0000-000000000001`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ description: "Updated" }),
    });
    assert.equal(patchEdgeRes.status, 409);
    assert.deepEqual(await patchEdgeRes.json(), { error: "knowledge_graph_disabled" });

    // 9. DELETE /graph/edges/:edgeId
    const deleteEdgeRes = await fetch(`${base}/graph/edges/00000000-0000-0000-0000-000000000001`, {
      method: "DELETE",
    });
    assert.equal(deleteEdgeRes.status, 409);
    assert.deepEqual(await deleteEdgeRes.json(), { error: "knowledge_graph_disabled" });

    // 10. GET /journey remains unaffected
    const journeyRes = await fetch(`${base}/journey`);
    assert.equal(journeyRes.status, 409);
    assert.deepEqual(await journeyRes.json(), { error: "journey_disabled" });
    assert.equal(journeyCalled, false, "disabled journey must not compute its route");
    journeyEnabled = true;
    const enabledJourney = await fetch(`${base}/journey`);
    assert.equal(enabledJourney.status, 200);
    assert.deepEqual(await enabledJourney.json(), { stops: [], legs: [] });
    assert.equal(journeyCalled, true);
    assert.equal((await fetch(`${base}/graph`)).status, 409, "Journey is independent of the graph flag");
  } finally {
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("requireKnowledgeGraph: when graph flag is unset (default off), graph routes return 409", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-graph-gate-unset-"));
  const pool = await testPool();
  const campaign = new CampaignManager(pool, dir);
  const created = await campaign.createCampaign("Unset Gate Campaign");

  const app = createServer({
    campaign,
    campaignsDir: dir,
    publicDir: path.resolve("public"),
    pool,
    getSettings: () => ({}) as GlobalSettings,
    getCampaignGraph: async () => ({ nodes: [], edges: [] }),
    getCampaignJourney: async () => ({ stops: [], legs: [] }),
  } as unknown as ServerDeps);

  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}/api/campaigns/${created.id}`;

    const res = await fetch(`${base}/graph`);
    assert.equal(res.status, 409);
    assert.deepEqual(await res.json(), { error: "knowledge_graph_disabled" });
  } finally {
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("requireKnowledgeGraph: when graph is on (knowledgeGraphEnabled=true), graph routes function normally as before", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-graph-gate-on-"));
  const pool = await testPool();
  const campaign = new CampaignManager(pool, dir);
  const created = await campaign.createCampaign("Enabled Graph Campaign");
  const graph = new CampaignGraphManager(pool);

  let askCalled = false;
  const app = createServer({
    campaign,
    campaignsDir: dir,
    publicDir: path.resolve("public"),
    pool,
    getSettings: () => ({ knowledgeGraphEnabled: true } as GlobalSettings),
    getCampaignGraph: async (campaignId: string) => graph.load(campaignId),
    getCampaignJourney: async () => ({ stops: [], legs: [] }),
    askCampaignGraph: async () => {
      askCalled = true;
      return { answer: "The king is Arthur", costUsd: 0.005 };
    },
    graph,
    createGraphNode: async (campaignId: string, input: never) => graph.createNode(campaignId, input),
  } as unknown as ServerDeps);

  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}/api/campaigns/${created.id}`;

    // 1. GET /graph -> 200
    const getRes = await fetch(`${base}/graph`);
    assert.equal(getRes.status, 200);
    const graphData = await getRes.json() as { nodes: unknown[]; edges: unknown[] };
    assert.ok(Array.isArray(graphData.nodes));

    // 2. POST /graph/nodes -> 201
    const createRes = await fetch(`${base}/graph/nodes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Tavern", type: "place", description: "a cozy place" }),
    });
    assert.equal(createRes.status, 201);

    // 3. POST /graph/ask -> 200
    const askRes = await fetch(`${base}/graph/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: "Who is the king?" }),
    });
    assert.equal(askRes.status, 200);
    assert.equal(askCalled, true);
    assert.deepEqual(await askRes.json(), { answer: "The king is Arthur", costUsd: 0.005 });
  } finally {
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});
