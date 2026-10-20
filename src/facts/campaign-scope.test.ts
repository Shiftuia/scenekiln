import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type pg from "pg";
import { CampaignManager } from "../campaign/campaign-manager.js";
import { askGraph } from "./ask.js";
import { CampaignGraphManager } from "./graph-manager.js";
import { extractSessionFacts } from "./session-facts.js";
import { SessionManager, listSessions } from "../session/session-manager.js";
import { testPool } from "../testing/test-db.js";
import type { LLMProvider } from "../llm/provider.js";

async function withCampaigns(fn: (ctx: { pool: pg.Pool; campaignsDir: string; campaigns: CampaignManager; graph: CampaignGraphManager }) => Promise<void>) {
  const root = await mkdtemp(path.join(tmpdir(), "dnd-campaign-scope-"));
  const pool = await testPool();
  try {
    await fn({ pool, campaignsDir: path.join(root, "campaigns"), campaigns: new CampaignManager(pool, path.join(root, "campaigns")), graph: new CampaignGraphManager(pool) });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function analysis(summary: string) {
  return {
    summary,
    current_scene: { location: "ruins", description: summary, characters_present: [], important_visual_elements: [] },
    generate_image: false,
    reason: "",
    image_prompt: "",
  };
}

function factLlm(): LLMProvider {
  return {
    async complete(request) {
      const alpha = request.user.includes("Alpha");
      if (request.jsonSchema?.name === "fact_extraction") {
        return JSON.stringify({
          entities: [{ name: alpha ? "Alpha relic" : "Beta relic", type: "item", description: alpha ? "belongs to Alpha" : "belongs to Beta" }],
          relations: [],
        });
      }
      return JSON.stringify({
        nodes: [{ tempName: alpha ? "Alpha relic" : "Beta relic", matchedNodeId: null, type: "item", aliases: [], description: alpha ? "belongs to Alpha" : "belongs to Beta" }],
        edges: [],
      });
    },
  };
}

async function createExtractedSession(pool: pg.Pool, campaignsDir: string, graph: CampaignGraphManager, campaignId: string, summary: string): Promise<{ session: SessionManager; id: string }> {
  const session = new SessionManager(pool, campaignsDir, 600);
  const dirs = await session.startNew(campaignId, 600);
  const chunk = session.createChunk(0, path.join(dirs.audio, "chunk-001.webm"));
  session.updateChunk(chunk.id, { status: "DONE", analysis: analysis(summary) });
  await session.flush();
  const id = session.sessionId!;
  await extractSessionFacts(pool, campaignsDir, factLlm(), graph, campaignId, id);
  return { session, id };
}

test("facts extracted concurrently stay campaign-isolated, while later sessions retain the whole campaign graph", async () => {
  await withCampaigns(async ({ pool, campaignsDir, campaigns, graph }) => {
    const alpha = await campaigns.createCampaign("Alpha");
    const beta = await campaigns.createCampaign("Beta");
    const [alphaFirst, betaFirst] = await Promise.all([
      createExtractedSession(pool, campaignsDir, graph, alpha.id, "Alpha found an ancient relic."),
      createExtractedSession(pool, campaignsDir, graph, beta.id, "Beta found an ancient relic."),
    ]);

    assert.deepEqual((await graph.load(alpha.id)).nodes.map((node) => node.name), ["Alpha relic"]);
    assert.deepEqual((await graph.load(beta.id)).nodes.map((node) => node.name), ["Beta relic"]);

    const alphaSecond = await createExtractedSession(pool, campaignsDir, graph, alpha.id, "Alpha safeguarded the relic.");
    const alphaGraph = await graph.load(alpha.id);
    assert.equal(alphaGraph.nodes.filter((node) => node.name === "Alpha relic").length, 2, "each extraction is append-only");
    assert.equal(alphaGraph.nodes.some((node) => node.firstSeenSessionId === alphaFirst.id), true);
    assert.equal(alphaGraph.nodes.some((node) => node.firstSeenSessionId === alphaSecond.id), true);

    let questionContext = "";
    await askGraph({ async complete(request) { questionContext = request.user; return "The Alpha relic is recorded."; } }, alphaGraph, "What did Alpha find?");
    assert.match(questionContext, /Alpha relic/);
    assert.doesNotMatch(questionContext, /Beta relic/);

    const summaries = await listSessions(pool, alpha.id);
    assert.equal(summaries.length, 2);
    assert.deepEqual(summaries.map((summary) => summary.chunkCount).sort(), [1, 1]);

    await alphaSecond.session.deleteSession(alpha.id, alphaSecond.id, "test");
    assert.equal((await graph.load(alpha.id)).nodes.some((node) => node.firstSeenSessionId === alphaFirst.id), true, "deleting a session must not delete campaign facts");
    assert.equal((await listSessions(pool, alpha.id)).length, 1);
    assert.equal(betaFirst.session.sessionId !== undefined, true);
  });
});

test("append-only supersession history and campaign deletion cascade preserve neighboring campaigns", async () => {
  await withCampaigns(async ({ pool, campaignsDir, campaigns, graph }) => {
    const alpha = await campaigns.createCampaign("Alpha");
    const beta = await campaigns.createCampaign("Beta");
    const { id: alphaSession } = await createExtractedSession(pool, campaignsDir, graph, alpha.id, "Alpha found an ancient relic.");
    await createExtractedSession(pool, campaignsDir, graph, beta.id, "Beta found an ancient relic.");

    const [owner] = (await graph.load(alpha.id)).nodes;
    const target = await graph.createNode(alpha.id, { name: "Alpha vault", type: "place", description: "a vault" }, alphaSession);
    const original = await graph.createEdge(alpha.id, { fromId: owner.id, toId: target.id, type: "stored_in", description: "The relic is in the vault." }, alphaSession);
    const replacement = {
      id: graph.newEdgeId(),
      type: "lost_from",
      fromId: owner.id,
      toId: target.id,
      description: "The relic vanished from the vault.",
      sessionId: "later-session",
      supersedes: original.id,
      createdAt: new Date().toISOString(),
    };
    await graph.merge(alpha.id, [], [replacement]);

    const beforeDelete = await graph.load(alpha.id);
    assert.equal(beforeDelete.edges.find((edge) => edge.id === original.id)?.description, "The relic is in the vault.");
    assert.equal(beforeDelete.edges.find((edge) => edge.id === replacement.id)?.supersedes, original.id);

    await pool.query("DELETE FROM campaigns WHERE id = $1", [alpha.id]);
    const cascaded = await Promise.all([
      pool.query<{ count: string }>("SELECT count(*) FROM fact_nodes WHERE campaign_id = $1", [alpha.id]),
      pool.query<{ count: string }>("SELECT count(*) FROM fact_edges WHERE id = ANY($1)", [[original.id, replacement.id]]),
      pool.query<{ count: string }>("SELECT count(*) FROM fact_change_events WHERE campaign_id = $1", [alpha.id]),
      pool.query<{ count: string }>("SELECT count(*) FROM game_sessions WHERE campaign_id = $1", [alpha.id]),
    ]);
    for (const result of cascaded) assert.equal(result.rows[0].count, "0", "campaign-owned rows must cascade");
    assert.deepEqual((await graph.load(beta.id)).nodes.map((node) => node.name), ["Beta relic"]);
  });
});
