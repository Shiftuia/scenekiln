import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { SessionManager, listSessions } from "../session/session-manager.js";
import { CampaignGraphManager } from "./graph-manager.js";
import { extractSessionFacts } from "./session-facts.js";
import type { LLMProvider } from "../llm/provider.js";
import { testPool } from "../testing/test-db.js";
import { CampaignManager } from "../campaign/campaign-manager.js";
import { getFactPrompts } from "./prompts.js";

async function withTempCampaignsDir(fn: (dir: string, pool: Awaited<ReturnType<typeof testPool>>, campaignId: string) => Promise<void>) {
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-session-facts-"));
  const pool = await testPool();
  const campaign = new CampaignManager(pool, dir);
  const created = await campaign.createCampaign("Session Facts Test");
  try {
    await fn(dir, pool, created.id);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function scriptedLlm(byName: Record<string, string>, model = "test-model"): LLMProvider {
  return {
    async complete(req) {
      const pick = byName[req.jsonSchema?.name ?? ""];
      if (!pick) throw new Error(`No scripted response for ${req.jsonSchema?.name}`);
      req.onUsage?.({ model, costUsd: 0.001 });
      return pick;
    },
  };
}

test("extractSessionFacts marks the session running then done, and merges facts from DONE chunks with analysis", async () => {
  await withTempCampaignsDir(async (campaignsDir, pool, CAMPAIGN) => {
    const session = new SessionManager(pool, campaignsDir, 600);
    await session.startNew(CAMPAIGN, 600);
    const sessionId = session.sessionId!;
    const chunk = session.createChunk(0, "unused.wav");
    session.updateChunk(chunk.id, {
      status: "DONE",
      analysis: {
        summary: "The party found a sword.",
        current_scene: { location: "cave", description: "dark", characters_present: [], important_visual_elements: [] },
        generate_image: false,
        reason: "",
        image_prompt: "",
      },
    });
    await session.flush();

    const graphManager = new CampaignGraphManager(pool);
    const llm = scriptedLlm({
      fact_extraction: JSON.stringify({ entities: [{ name: "Sword", type: "item", description: "a sword" }], relations: [] }),
      fact_reduction: JSON.stringify({
        nodes: [{ tempName: "Sword", matchedNodeId: null, type: "item", aliases: [], description: "a sword" }],
        edges: [],
      }),
    });

    await extractSessionFacts(pool, campaignsDir, llm, graphManager, CAMPAIGN, sessionId);

    const graph = await graphManager.load(CAMPAIGN);
    assert.equal(graph.nodes.length, 1);
    assert.equal(graph.nodes[0].name, "Sword");

    const status = await pool.query<{ fact_extraction_status: string | null }>(
      `SELECT fact_extraction_status FROM game_sessions WHERE campaign_id = $1 AND slug = $2`,
      [CAMPAIGN, sessionId],
    );
    assert.equal(status.rows[0]?.fact_extraction_status, "done");
  });
});

test("extractSessionFacts records factExtractionStatus=failed with the error message on an LLM failure, without throwing", async () => {
  await withTempCampaignsDir(async (campaignsDir, pool, CAMPAIGN) => {
    const session = new SessionManager(pool, campaignsDir, 600);
    await session.startNew(CAMPAIGN, 600);
    const sessionId = session.sessionId!;
    const chunk = session.createChunk(0, "unused.wav");
    session.updateChunk(chunk.id, {
      status: "DONE",
      analysis: {
        summary: "x",
        current_scene: { location: "x", description: "x", characters_present: [], important_visual_elements: [] },
        generate_image: false,
        reason: "",
        image_prompt: "",
      },
    });
    await session.flush();

    const graphManager = new CampaignGraphManager(pool);
    const llm: LLMProvider = { async complete() { throw new Error("provider down"); } };

    await extractSessionFacts(pool, campaignsDir, llm, graphManager, CAMPAIGN, sessionId);

    const status = await pool.query<{ fact_extraction_status: string | null; fact_extraction_error: string | null }>(
      `SELECT fact_extraction_status, fact_extraction_error FROM game_sessions WHERE campaign_id = $1 AND slug = $2`,
      [CAMPAIGN, sessionId],
    );
    assert.equal(status.rows[0]?.fact_extraction_status, "failed");
    assert.match(status.rows[0]?.fact_extraction_error ?? "", /provider down/);
  });
});

test("extractSessionFacts is a no-op that still marks done when there are no eligible chunks (all skipped/no analysis)", async () => {
  await withTempCampaignsDir(async (campaignsDir, pool, CAMPAIGN) => {
    const session = new SessionManager(pool, campaignsDir, 600);
    await session.startNew(CAMPAIGN, 600);
    const sessionId = session.sessionId!;
    const chunk = session.createChunk(0, "unused.wav");
    session.updateChunk(chunk.id, { status: "DONE", skipReason: "skipped: silent/too short" });
    await session.flush();

    const graphManager = new CampaignGraphManager(pool);
    const llm: LLMProvider = { async complete() { throw new Error("must not be called"); } };

    await extractSessionFacts(pool, campaignsDir, llm, graphManager, CAMPAIGN, sessionId);

    const status = await pool.query<{ fact_extraction_status: string | null }>(
      `SELECT fact_extraction_status FROM game_sessions WHERE campaign_id = $1 AND slug = $2`,
      [CAMPAIGN, sessionId],
    );
    assert.equal(status.rows[0]?.fact_extraction_status, "done");
  });
});

test("a re-run after Continue -> Stop only extracts chunks past the previous run's watermark, never re-feeding already-merged chunks (fact-extraction-analysis.md §4)", async () => {
  await withTempCampaignsDir(async (campaignsDir, pool, CAMPAIGN) => {
    const session = new SessionManager(pool, campaignsDir, 600);
    await session.startNew(CAMPAIGN, 600);
    const sessionId = session.sessionId!;
    const chunk0 = session.createChunk(0, "unused.wav");
    session.updateChunk(chunk0.id, {
      status: "DONE",
      analysis: {
        summary: "The party found a sword.",
        current_scene: { location: "cave", description: "dark", characters_present: [], important_visual_elements: [] },
        generate_image: false,
        reason: "",
        image_prompt: "",
      },
    });
    await session.flush();

    const graphManager = new CampaignGraphManager(pool);
    let extractorCalls = 0;
    const llm: LLMProvider = {
      async complete(req) {
        if (req.jsonSchema?.name === "fact_extraction") {
          extractorCalls++;
          return JSON.stringify({ entities: [{ name: `Item${extractorCalls}`, type: "item", description: "a thing" }], relations: [] });
        }
        return JSON.stringify({
          nodes: [{ tempName: `Item${extractorCalls}`, matchedNodeId: null, type: "item", aliases: [], description: "a thing" }],
          edges: [],
        });
      },
    };

    // First run (session just stopped): extracts chunk 0.
    await extractSessionFacts(pool, campaignsDir, llm, graphManager, CAMPAIGN, sessionId);
    assert.equal(extractorCalls, 1);
    assert.equal((await graphManager.load(CAMPAIGN)).nodes.length, 1);

    // Continue -> record chunk 1 -> Stop again: only the NEW chunk must be extracted.
    const chunk1 = session.createChunk(1, "unused2.wav");
    session.updateChunk(chunk1.id, {
      status: "DONE",
      analysis: {
        summary: "The party found a shield.",
        current_scene: { location: "cave", description: "dark", characters_present: [], important_visual_elements: [] },
        generate_image: false,
        reason: "",
        image_prompt: "",
      },
    });
    await session.flush();

    await extractSessionFacts(pool, campaignsDir, llm, graphManager, CAMPAIGN, sessionId);
    assert.equal(extractorCalls, 2, "chunk 0 must not be re-extracted a second time");
    assert.equal((await graphManager.load(CAMPAIGN)).nodes.length, 2, "chunk 0's fact must not be duplicated");

    // A third run with nothing new (no Continue happened) is a pure no-op.
    await extractSessionFacts(pool, campaignsDir, llm, graphManager, CAMPAIGN, sessionId);
    assert.equal(extractorCalls, 2);
    assert.equal((await graphManager.load(CAMPAIGN)).nodes.length, 2);
  });
});

test("task 4: a session started while test mode is on is stamped testMode:true at creation; a normal session has no stamp", async () => {
  await withTempCampaignsDir(async (campaignsDir, pool, CAMPAIGN) => {
    const testSession = new SessionManager(pool, campaignsDir, 600);
    await testSession.startNew(CAMPAIGN, 600, { testMode: true });
    await testSession.flush();

    const realSession = new SessionManager(pool, campaignsDir, 600);
    await realSession.startNew(CAMPAIGN, 600, { testMode: false });
    await realSession.flush();

    const summaries = await listSessions(pool, CAMPAIGN);
    assert.equal(summaries.find((s) => s.id === testSession.sessionId)?.testMode, true);
    assert.equal(summaries.find((s) => s.id === realSession.sessionId)?.testMode, undefined);
  });
});

test("Card 4 step 5: an off_topic chunk's transcript/analysis never reaches extractAndReduce, while a normal DONE chunk in the same session still does", async () => {
  await withTempCampaignsDir(async (campaignsDir, pool, CAMPAIGN) => {
    const session = new SessionManager(pool, campaignsDir, 600);
    await session.startNew(CAMPAIGN, 600);
    const sessionId = session.sessionId!;

    // Chunk 0: normal in-game DONE chunk — must be extracted.
    const chunk0 = session.createChunk(0, "unused0.wav");
    session.updateChunk(chunk0.id, {
      status: "DONE",
      analysis: {
        summary: "The party found a sword.",
        current_scene: { location: "cave", description: "dark", characters_present: [], important_visual_elements: [] },
        generate_image: false,
        reason: "",
        image_prompt: "",
        in_game: true,
      },
    });

    // Chunk 1: off_topic (pure table talk) — must be excluded even though
    // it's DONE and has an analysis payload.
    const chunk1 = session.createChunk(1, "unused1.wav");
    session.updateChunk(chunk1.id, {
      status: "DONE",
      offTopic: true,
      analysis: {
        summary: "The table argued about pizza toppings.",
        current_scene: { location: "cave", description: "dark", characters_present: [], important_visual_elements: [] },
        generate_image: false,
        reason: "",
        image_prompt: "",
        in_game: false,
      },
    });
    await session.flush();

    const graphManager = new CampaignGraphManager(pool);
    const extractionCalls: unknown[] = [];
    const llm: LLMProvider = {
      async complete(req) {
        if (req.jsonSchema?.name === "fact_extraction") {
          extractionCalls.push(req.user);
          return JSON.stringify({ entities: [{ name: "Sword", type: "item", description: "a sword" }], relations: [] });
        }
        return JSON.stringify({
          nodes: [{ tempName: "Sword", matchedNodeId: null, type: "item", aliases: [], description: "a sword" }],
          edges: [],
        });
      },
    };

    await extractSessionFacts(pool, campaignsDir, llm, graphManager, CAMPAIGN, sessionId);

    assert.equal(extractionCalls.length, 1, "only the non-off_topic chunk should reach the extractor");
    assert.match(String(extractionCalls[0]), /sword/i);
    assert.doesNotMatch(String(extractionCalls[0]), /pizza/i, "the off_topic chunk's content must never reach extractAndReduce");

    const graph = await graphManager.load(CAMPAIGN);
    assert.equal(graph.nodes.length, 1);
    assert.equal(graph.nodes[0].name, "Sword");
  });
});

test("extractSessionFacts persists every map/reduce call's raw response to fact_extraction_calls, tagged with session/chunk/step (fact-extraction-analysis.md §9 card A)", async () => {
  await withTempCampaignsDir(async (campaignsDir, pool, CAMPAIGN) => {
    const session = new SessionManager(pool, campaignsDir, 600);
    await session.startNew(CAMPAIGN, 600);
    const sessionId = session.sessionId!;
    const chunk = session.createChunk(0, "unused.wav");
    session.updateChunk(chunk.id, {
      status: "DONE",
      analysis: {
        summary: "The party found a sword.",
        current_scene: { location: "cave", description: "dark", characters_present: [], important_visual_elements: [] },
        generate_image: false,
        reason: "",
        image_prompt: "",
      },
    });
    await session.flush();

    const graphManager = new CampaignGraphManager(pool);
    const llm = scriptedLlm({
      fact_extraction: JSON.stringify({ entities: [{ name: "Sword", type: "item", description: "a sword" }], relations: [] }),
      fact_reduction: JSON.stringify({
        nodes: [{ tempName: "Sword", matchedNodeId: null, type: "item", aliases: [], description: "a sword" }],
        edges: [],
      }),
    });

    await extractSessionFacts(pool, campaignsDir, llm, graphManager, CAMPAIGN, sessionId);

    const calls = await pool.query<{ step: string; chunk_id: string | null; raw_response: string; prompt_version: string | null }>(
      `SELECT step, chunk_id, raw_response, prompt_version FROM fact_extraction_calls WHERE campaign_id = $1 AND session_id = $2 ORDER BY id`,
      [CAMPAIGN, sessionId],
    );
    assert.equal(calls.rowCount, 2, "one map call and one reduce call");
    assert.equal(calls.rows[0].step, "map");
    assert.equal(calls.rows[0].chunk_id, "chunk-001");
    assert.match(calls.rows[0].raw_response, /Sword/);
    assert.equal(calls.rows[0].prompt_version, getFactPrompts().extractor.version, "map call is tagged with the extractor prompt's version");
    assert.equal(calls.rows[1].step, "reduce");
    assert.equal(calls.rows[1].chunk_id, null);
    assert.equal(calls.rows[1].prompt_version, getFactPrompts().reducer.version, "reduce call is tagged with the reducer prompt's version");
  });
});

test("extractSessionFacts logs one generation_costs row per map/reduce call (fact_extraction/fact_reduction), same as every other provider call type", async () => {
  await withTempCampaignsDir(async (campaignsDir, pool, CAMPAIGN) => {
    const session = new SessionManager(pool, campaignsDir, 600);
    await session.startNew(CAMPAIGN, 600);
    const sessionId = session.sessionId!;
    const chunk = session.createChunk(0, "unused.wav");
    session.updateChunk(chunk.id, {
      status: "DONE",
      analysis: {
        summary: "The party found a sword.",
        current_scene: { location: "cave", description: "dark", characters_present: [], important_visual_elements: [] },
        generate_image: false,
        reason: "",
        image_prompt: "",
      },
    });
    await session.flush();

    const graphManager = new CampaignGraphManager(pool);
    const llm = scriptedLlm({
      fact_extraction: JSON.stringify({ entities: [{ name: "Sword", type: "item", description: "a sword" }], relations: [] }),
      fact_reduction: JSON.stringify({
        nodes: [{ tempName: "Sword", matchedNodeId: null, type: "item", aliases: [], description: "a sword" }],
        edges: [],
      }),
    }, "google/test-model");

    await extractSessionFacts(pool, campaignsDir, llm, graphManager, CAMPAIGN, sessionId);

    const dbSessionId = (await pool.query<{ id: number }>(`SELECT id FROM game_sessions WHERE campaign_id = $1 AND slug = $2`, [CAMPAIGN, sessionId])).rows[0].id;
    const costRows = await pool.query<{ call_type: string; model: string; provider_cost_usd: string; session_id: number }>(
      `SELECT call_type, model, provider_cost_usd, session_id FROM generation_costs WHERE campaign_id = $1 ORDER BY id`,
      [CAMPAIGN],
    );
    assert.equal(costRows.rowCount, 2, "one fact_extraction row (map) and one fact_reduction row (reduce)");
    assert.equal(costRows.rows[0].call_type, "fact_extraction");
    assert.equal(costRows.rows[1].call_type, "fact_reduction");
    for (const row of costRows.rows) {
      assert.equal(row.model, "google/test-model");
      assert.equal(Number.parseFloat(row.provider_cost_usd), 0.001);
      assert.equal(row.session_id, dbSessionId);
    }
  });
});

/**
 * item 2: extraction.ts's onUsage-driven recordCost is a bare
 * `void recordGenerationCost(...)` — fire-and-forget, same shape runner.ts's
 * own comment calls out as the "pool.end() right after races this insert"
 * bug it was fixed for elsewhere. A slow INSERT INTO generation_costs must
 * not still be in flight once extractSessionFacts's returned promise
 * resolves, or a short-lived caller (scripts/facts-rebuild.ts calls
 * pool.end() in its `finally` right after this call) silently drops the row.
 */
test("extractSessionFacts awaits its generation_costs writes before returning, so a caller that pool.end()s right after does not race a dropped row", async () => {
  await withTempCampaignsDir(async (campaignsDir, pool, CAMPAIGN) => {
    const session = new SessionManager(pool, campaignsDir, 600);
    await session.startNew(CAMPAIGN, 600);
    const sessionId = session.sessionId!;
    const chunk = session.createChunk(0, "unused.wav");
    session.updateChunk(chunk.id, {
      status: "DONE",
      analysis: {
        summary: "The party found a sword.",
        current_scene: { location: "cave", description: "dark", characters_present: [], important_visual_elements: [] },
        generate_image: false,
        reason: "",
        image_prompt: "",
      },
    });
    await session.flush();

    const graphManager = new CampaignGraphManager(pool);
    const llm = scriptedLlm({
      fact_extraction: JSON.stringify({ entities: [{ name: "Sword", type: "item", description: "a sword" }], relations: [] }),
      fact_reduction: JSON.stringify({
        nodes: [{ tempName: "Sword", matchedNodeId: null, type: "item", aliases: [], description: "a sword" }],
        edges: [],
      }),
    }, "google/test-model");

    // Delays only the generation_costs INSERT so its promise is still
    // pending when extractAndReduce's own awaited work (map/reduce calls,
    // the merge) finishes — reproducing the exact race a short-lived
    // script's immediately-following pool.end() would hit.
    const slowPool = {
      query: (sql: string, params?: unknown[]) =>
        sql.includes("INSERT INTO generation_costs")
          ? new Promise((resolve) => setTimeout(() => resolve(pool.query(sql, params)), 50))
          : pool.query(sql, params),
    } as typeof pool;

    await extractSessionFacts(slowPool, campaignsDir, llm, graphManager, CAMPAIGN, sessionId);

    // No extra wait here — if extractSessionFacts returned before the
    // delayed insert actually landed, this read (run on the real pool,
    // immediately after awaiting the function under test) sees nothing.
    const costRows = await pool.query<{ call_type: string }>(
      `SELECT call_type FROM generation_costs WHERE campaign_id = $1`,
      [CAMPAIGN],
    );
    assert.equal(costRows.rowCount, 2, "both cost rows (map + reduce) must have landed before extractSessionFacts resolved");
  });
});

