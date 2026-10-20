import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { MockAgent, setGlobalDispatcher, getGlobalDispatcher } from "undici";
import { GroqProvider } from "../llm/groq.js";
import { OpenRouterProvider } from "../llm/openrouter.js";
import { config } from "../config.js";
import { extractAndReduce, reduceSessionFacts } from "./extraction.js";
import { CampaignGraphManager } from "./graph-manager.js";
import { getFactPrompts } from "./prompts.js";
import { testPool } from "../testing/test-db.js";
import { CampaignManager } from "../campaign/campaign-manager.js";

// These tests replace the scripted-LLM stub extraction.test.ts uses with the
// real GroqProvider/OpenRouterProvider clients pointed at a MockAgent, so the
// actual withTransportRetry counts/backoff/timeout handling in extraction.ts
// get exercised at the HTTP layer instead of being bypassed by a fake client.
// Restored in `after` so this doesn't leak into unrelated test files sharing
// this process.
const originalPaidCallsEnabled = config.paidCallsEnabled;
config.paidCallsEnabled = true;
after(() => { config.paidCallsEnabled = originalPaidCallsEnabled; });

const originalDispatcher = getGlobalDispatcher();

function withMockAgent<T>(fn: (agent: MockAgent) => Promise<T>): Promise<T> {
  const agent = new MockAgent();
  setGlobalDispatcher(agent);
  agent.disableNetConnect();
  return fn(agent).finally(() => setGlobalDispatcher(originalDispatcher));
}

async function withCampaign(fn: (manager: CampaignGraphManager, campaignId: string) => Promise<void>) {
  const pool = await testPool();
  const campaign = new CampaignManager(pool, `/tmp/dnd-extract-http-${randomUUID()}`);
  const created = await campaign.createCampaign("HTTP Retry Test Campaign");
  const manager = new CampaignGraphManager(pool);
  await fn(manager, created.id);
}

/**
 * Real setTimeout/AbortController-driven backoff (withTransportRetry's 5s/20s
 * delays, and each client's 120s request timeout) would make this suite take
 * minutes. node:test's mock.timers requires ticking in lockstep with exactly
 * when each setTimeout call gets scheduled, which is fragile against
 * multi-await retry code we don't control chunk-by-chunk. Collapsing every
 * delay to fire on the next macrotask instead keeps the real
 * backoff/timeout code paths intact (still counts attempts, still classifies
 * errors) while keeping wall-clock runtime under a second.
 */
function withInstantTimers<T>(fn: () => Promise<T>): Promise<T> {
  const realSetTimeout = globalThis.setTimeout;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (globalThis as any).setTimeout = (cb: (...args: unknown[]) => void, _ms?: number, ...args: unknown[]) => realSetTimeout(cb, 0, ...args);
  return fn().finally(() => {
    globalThis.setTimeout = realSetTimeout;
  });
}

const mapResponseBody = JSON.stringify({
  entities: [{ name: "Борин", type: "character", description: "a warrior" }],
  relations: [],
});
const reduceResponseBody = JSON.stringify({
  nodes: [{ tempName: "Борин", matchedNodeId: null, type: "character", aliases: [], description: "a warrior" }],
  edges: [],
});

const oneChunk = [{ chunkId: "chunk-001", summary: "s1", location: "cave", sceneDescription: "dark", characterActions: [] }];

test("OpenRouter map/reduce: transient 429s/5xx are retried the exact count withTransportRetry allows, then succeed", { timeout: 15_000 }, async () => {
  await withInstantTimers(() =>
    withMockAgent(async (agent) => {
      await withCampaign(async (manager, campaignId) => {
        const pool = agent.get("https://openrouter.ai");
        // Map call: two 429s then success — withTransportRetry allows exactly 2 retries (delaysMs=[5000,20000]).
        pool.intercept({ path: "/api/v1/chat/completions", method: "POST" }).reply(429, { error: { message: "rate limited" } });
        pool.intercept({ path: "/api/v1/chat/completions", method: "POST" }).reply(429, { error: { message: "rate limited" } });
        pool.intercept({ path: "/api/v1/chat/completions", method: "POST" }).reply(200, { choices: [{ message: { content: mapResponseBody } }] });
        // Reduce call: one 5xx then success.
        pool.intercept({ path: "/api/v1/chat/completions", method: "POST" }).reply(503, { error: { message: "overloaded" } });
        pool.intercept({ path: "/api/v1/chat/completions", method: "POST" }).reply(200, { choices: [{ message: { content: reduceResponseBody } }] });

        const llm = new OpenRouterProvider("test-openrouter-key", () => "openrouter/default-model");
        const graph = await extractAndReduce(llm, manager, campaignId, "s1", oneChunk);

        assert.equal(graph.nodes.length, 1);
        assert.equal(graph.nodes[0].name, "Борин");
      });
    }),
  );
});

test("OpenRouter map: a fourth consecutive 429 exhausts withTransportRetry's budget and throws", { timeout: 15_000 }, async () => {
  await withInstantTimers(() =>
    withMockAgent(async (agent) => {
      await withCampaign(async (manager, campaignId) => {
        const pool = agent.get("https://openrouter.ai");
        pool.intercept({ path: "/api/v1/chat/completions", method: "POST" }).reply(429, { error: { message: "rate limited" } }).times(3);

        const llm = new OpenRouterProvider("test-openrouter-key", () => "openrouter/default-model");
        await assert.rejects(() => extractAndReduce(llm, manager, campaignId, "s1", oneChunk), /429/);
      });
    }),
  );
});

test("Groq map: malformed-but-parseable JSON gets exactly one immediate retry (no backoff), then succeeds", { timeout: 15_000 }, async () => {
  await withMockAgent(async (agent) => {
    await withCampaign(async (manager, campaignId) => {
      const pool = agent.get("https://api.groq.com");
      // Genuinely unparseable JSON with no recoverable {...} span at all (extractJsonObject's every repair path fails) — the map step's non-transport-error branch, one immediate retry.
      pool.intercept({ path: "/openai/v1/chat/completions", method: "POST" }).reply(200, { choices: [{ message: { content: "not json at all, no braces" } }] });
      pool.intercept({ path: "/openai/v1/chat/completions", method: "POST" }).reply(200, { choices: [{ message: { content: mapResponseBody } }] });
      pool.intercept({ path: "/openai/v1/chat/completions", method: "POST" }).reply(200, { choices: [{ message: { content: reduceResponseBody } }] });

      const llm = new GroqProvider("test-groq-key", () => "groq/compound");
      const graph = await extractAndReduce(llm, manager, campaignId, "s1", oneChunk);
      assert.equal(graph.nodes.length, 1);
    });
  });
});

test("Groq reduce: a request that times out is retried (matches the 429/5xx transient-transport classification) then succeeds", { timeout: 15_000 }, async () => {
  await withInstantTimers(() =>
    withMockAgent(async (agent) => {
      const pool = agent.get("https://api.groq.com");
      // REQUEST_TIMEOUT_MS in groq/client.ts is 120_000 — MockAgent's .delay() is real wall-clock, so
      // instead of waiting it out we make the first attempt never resolve and let the client's own
      // instant-firing AbortController (via withInstantTimers) time it out immediately.
      pool.intercept({ path: "/openai/v1/chat/completions", method: "POST" }).reply(200, () => new Promise(() => {}));
      pool.intercept({ path: "/openai/v1/chat/completions", method: "POST" }).reply(200, { choices: [{ message: { content: reduceResponseBody } }] });

      const { reducer } = getFactPrompts();
      const llm = new GroqProvider("test-groq-key", () => "groq/compound");
      const graphManagerStub = { newNodeId: () => randomUUID(), newEdgeId: () => randomUUID() };
      const { nodes } = await reduceSessionFacts(
        llm,
        { nodes: [], edges: [] },
        [{ chunkId: "chunk-001", name: "Борин", type: "character", description: "a warrior" }],
        [],
        "s1",
        reducer,
        undefined,
        graphManagerStub,
      );
      assert.equal(nodes.length, 1);
    }),
  );
});
