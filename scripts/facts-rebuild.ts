// Re-runs fact extraction for a session, either replaying the saved map-step
// responses (default, no re-paying for extraction) or redoing the map step
// too (--fresh-map). Card body item 3: "берёт сохранённые ответы шага 1 и
// заново выполняет шаг 2".
//
// Usage:
//   npm run facts:rebuild -- --session <sessionSlug> [--campaign <campaignId>] [--purge] [--fresh-map] [--paid]
//
// Flags:
//   --purge      Runs CampaignGraphManager.purgeSessionContributions() for
//                this session before rebuilding, so the rebuild starts from
//                a graph with none of this session's earlier (possibly
//                buggy) contributions still in it. Without this, a rebuild
//                on a session that was already extracted once ADDS to the
//                existing facts rather than replacing them.
//   --fresh-map  Ignores saved fact_extraction_calls map responses and
//                re-runs the map step from the chunks' analysis, same as a
//                live extraction. Without --fresh-map the script replays the
//                saved map responses — but ONLY if every saved response was
//                produced by the CURRENT fact-extractor prompt version; a
//                version mismatch aborts rather than silently applying
//                today's reducer rules to yesterday's (possibly
//                differently-shaped) extractor output (
//                the v3 reducer rules never took effect because the rebuild
//                replayed v2 extractor output without noticing).
//   --reduce-model  Overrides only the reduce step's model (map step always
//                uses config.openrouterModel/groqLlmModel) — for comparing
//                reduce model candidates without touching the configured
//                default. Omit to use the configured default, same as before
//                this flag existed.
//   --paid       The ONLY way this script's calls are billed. Without it,
//                everything below is a dry run: it prints what would be
//                sent (and a rough cost estimate from recent generation_costs
//                history) but makes no LLM call and writes nothing.
//                PAID_CALLS_ENABLED in the process's own environment is
//                irrelevant to this script — see the 2026-09 incident this
//                is guarding against ("Почему №2 не
//                сработал").
import pg from "pg";
import { config } from "../src/config.js";
import { reduceAllProposals, mapChunk, type MapProposal, type MapRelation, type ExtractionCostRecorder, type ExtractionCallRecorder } from "../src/facts/extraction.js";
import { FactExtractionOutputSchema } from "../src/facts/schema.js";
import { getFactPrompts } from "../src/facts/prompts.js";
import { loadAllChunkFactInputs } from "../src/facts/session-facts.js";
import { CampaignGraphManager } from "../src/facts/graph-manager.js";
import { OpenRouterProvider } from "../src/llm/openrouter.js";
import { GroqProvider } from "../src/llm/groq.js";
import type { LLMProvider } from "../src/llm/provider.js";
import { extractJsonObject } from "../src/llm/scene-state.js";
import { recordGenerationCost } from "../src/costs/cost-recorder.js";

const { Pool } = pg;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 ? process.argv[i + 1] : undefined;
}
const purge = process.argv.includes("--purge");
const freshMap = process.argv.includes("--fresh-map");
const paid = process.argv.includes("--paid");
const reduceModel = arg("reduce-model");
// The only place this script's paid-calls switch is set — deliberately
// ignoring whatever PAID_CALLS_ENABLED happens to be in the environment
// (see the doc comment above and config.ts's own kill-switch comment).
config.paidCallsEnabled = paid;

/** Rough estimate from the last 30 days' recorded fact_extraction/fact_reduction costs, printed before any paid call so a run's expected spend is visible up front (never a blocking gate — the operator's call to proceed). Returns undefined when there's no history to estimate from. */
async function estimateCostUsd(pool: pg.Pool, mapCallCount: number, reduceBatchCount: number): Promise<number | undefined> {
  const res = await pool.query<{ call_type: string; avg_cost: string | null; n: string }>(
    `SELECT call_type, avg(provider_cost_usd) AS avg_cost, count(*) AS n
     FROM generation_costs
     WHERE call_type IN ('fact_extraction', 'fact_reduction') AND provider_cost_usd IS NOT NULL
       AND created_at >= now() - interval '30 days'
     GROUP BY call_type`,
  );
  const avgByType = new Map(res.rows.filter((r) => r.avg_cost !== null).map((r) => [r.call_type, Number.parseFloat(r.avg_cost!)]));
  const avgMap = avgByType.get("fact_extraction");
  const avgReduce = avgByType.get("fact_reduction");
  if (avgMap === undefined && avgReduce === undefined) return undefined;
  return (avgMap ?? 0) * mapCallCount + (avgReduce ?? 0) * reduceBatchCount;
}

async function main() {
  const sessionId = arg("session");
  if (!sessionId) {
    console.error("Usage: facts:rebuild -- --session <sessionSlug> [--campaign <campaignId>] [--purge] [--fresh-map] [--reduce-model <id>] [--paid]");
    process.exit(1);
  }
  let campaignId = arg("campaign");

  const pool = new Pool({ connectionString: config.databaseUrl });
  try {
    if (!campaignId) {
      const rows = await pool.query<{ campaign_id: string }>(
        `SELECT DISTINCT campaign_id FROM game_sessions WHERE slug = $1`,
        [sessionId],
      );
      if (rows.rowCount === 0) throw new Error(`No session found with slug "${sessionId}"`);
      if (rows.rowCount! > 1) throw new Error(`Session slug "${sessionId}" exists in ${rows.rowCount} campaigns — pass --campaign to disambiguate`);
      campaignId = rows.rows[0].campaign_id;
    }

    const campaignRes = await pool.query<{ name: string; language: string }>(`SELECT name, language FROM campaigns WHERE id = $1`, [campaignId]);
    if (campaignRes.rowCount === 0) throw new Error(`Unknown campaign: ${campaignId}`);
    const { language } = campaignRes.rows[0];
    const rosterRes = await pool.query<{ name: string }>(`SELECT data->>'name' AS name FROM characters WHERE campaign_id = $1`, [campaignId]);
    const roster = rosterRes.rows.map((r) => r.name);

    const dbSessionRes = await pool.query<{ id: string }>(`SELECT id FROM game_sessions WHERE campaign_id = $1 AND slug = $2`, [campaignId, sessionId]);
    const dbSessionId = dbSessionRes.rows[0] ? Number(dbSessionRes.rows[0].id) : undefined;
    if (dbSessionId === undefined) throw new Error(`Session "${sessionId}" not found in campaign ${campaignId}`);

    const graphManager = new CampaignGraphManager(pool);
    const { extractor: extractorPrompt, reducer: reducerPrompt } = getFactPrompts();

    const recordCall: ExtractionCallRecorder = async (step, rawResponse, chunkId, promptVersion) => {
      await pool.query(
        `INSERT INTO fact_extraction_calls (campaign_id, session_id, step, chunk_id, raw_response, prompt_version) VALUES ($1, $2, $3, $4, $5, $6)`,
        [campaignId, sessionId, step, chunkId ?? null, rawResponse, promptVersion ?? null],
      );
    };
    const recordCost: ExtractionCostRecorder = (step, info) => {
      void recordGenerationCost(pool, {
        campaignId,
        sessionId: dbSessionId,
        callType: step === "map" ? "fact_extraction" : "fact_reduction",
        model: info.model,
        costUsd: info.costUsd,
        succeeded: true,
      });
    };

    let proposals: MapProposal[];
    let relations: MapRelation[];

    if (freshMap) {
      const inputs = await loadAllChunkFactInputs(pool, config.campaignsDir, dbSessionId);
      if (!inputs.length) throw new Error(`No DONE, on-topic chunks with analysis or transcript found for session "${sessionId}" — nothing to extract`);
      console.log(`--fresh-map: re-running the map step over ${inputs.length} chunk(s) with extractor@${extractorPrompt.version}.`);
      if (!paid) {
        const estimate = await estimateCostUsd(pool, inputs.length, 1);
        console.log("PAID_CALLS_ENABLED is not true (pass --paid) — dry run only, no map/reduce calls made, graph unchanged.");
        console.log(`Would run the map step on ${inputs.length} chunk(s), then reduce against campaign "${campaignRes.rows[0].name}" (${campaignId}), roster: ${roster.join(", ") || "(none)"}, language: ${language}.`);
        console.log(estimate !== undefined ? `Rough cost estimate (from last 30 days' fact_extraction/fact_reduction history): $${estimate.toFixed(4)}.` : "No recent fact_extraction/fact_reduction cost history to estimate from.");
        return;
      }
      const llm: LLMProvider =
        config.llmProvider === "groq"
          ? new GroqProvider(config.groqApiKey, () => config.groqLlmModel)
          : new OpenRouterProvider(config.openrouterApiKey, () => config.openrouterModel);
      proposals = [];
      relations = [];
      for (const input of inputs) {
        const { proposals: chunkProposals, relations: chunkRelations } = await mapChunk(llm, input, extractorPrompt, undefined, roster, language, recordCall, recordCost);
        proposals.push(...chunkProposals);
        relations.push(...chunkRelations);
      }
    } else {
      const mapCalls = await pool.query<{ chunk_id: string | null; raw_response: string; prompt_version: string | null }>(
        `SELECT chunk_id, raw_response, prompt_version FROM fact_extraction_calls
         WHERE campaign_id = $1 AND session_id = $2 AND step = 'map'
         ORDER BY created_at ASC`,
        [campaignId, sessionId],
      );
      if (mapCalls.rowCount === 0) {
        throw new Error(`No saved map-step responses for session "${sessionId}" (fact_extraction_calls is empty — nothing to rebuild from; use --fresh-map to re-run the map step)`);
      }
      const staleVersions = [...new Set(mapCalls.rows.map((r) => r.prompt_version).filter((v): v is string => v !== null && v !== extractorPrompt.version))];
      const untaggedCount = mapCalls.rows.filter((r) => r.prompt_version === null).length;
      if (staleVersions.length > 0) {
        throw new Error(
          `Saved map responses were produced by extractor@${staleVersions.join(", ")}, but the current extractor is @${extractorPrompt.version} — ` +
          `replaying them would apply today's reducer rules to a stale extractor's output. Re-run with --fresh-map to re-extract, or accept the mismatch by rebuilding against the matching prompt version.`,
        );
      }
      if (untaggedCount > 0) {
        console.warn(`${untaggedCount}/${mapCalls.rowCount} saved map response(s) predate prompt-version tagging (migration 0039) and can't be checked against extractor@${extractorPrompt.version} — proceeding, but verify manually if the results look off.`);
      }

      proposals = [];
      relations = [];
      let skipped = 0;
      for (const row of mapCalls.rows) {
        const chunkId = row.chunk_id ?? "";
        let parsed;
        try {
          parsed = FactExtractionOutputSchema.parse(extractJsonObject(row.raw_response, "Saved fact extraction"));
        } catch (err) {
          skipped++;
          console.warn(`Skipping unparseable saved map response for chunk "${chunkId}" (likely a truncated/interrupted call): ${(err as Error).message}`);
          continue;
        }
        for (const e of parsed.entities) proposals.push({ chunkId, name: e.name, type: e.type, description: e.description });
        for (const r of parsed.relations) relations.push({ chunkId, type: r.type, from: r.from, to: r.to, description: r.description, when: r.when, certainty: r.certainty });
      }
      console.log(`Loaded ${mapCalls.rowCount! - skipped}/${mapCalls.rowCount} saved map response(s) (${skipped} skipped as unparseable): ${proposals.length} proposal(s), ${relations.length} relation(s).`);
    }

    if (!paid) {
      const estimate = await estimateCostUsd(pool, 0, 1);
      console.log("PAID_CALLS_ENABLED is not true (pass --paid) — dry run only, no reduce call made, graph unchanged.");
      console.log(`Would reduce against campaign "${campaignRes.rows[0].name}" (${campaignId}), roster: ${roster.join(", ") || "(none)"}, language: ${language}.`);
      console.log(estimate !== undefined ? `Rough cost estimate (from last 30 days' fact_reduction history): $${estimate.toFixed(4)}.` : "No recent fact_reduction cost history to estimate from.");
      return;
    }

    if (purge) {
      console.log(`--purge: removing session "${sessionId}"'s existing contributions from the graph before rebuilding.`);
      await graphManager.purgeSessionContributions(campaignId, sessionId);
    }

    const llm: LLMProvider =
      config.llmProvider === "groq"
        ? new GroqProvider(config.groqApiKey, () => config.groqLlmModel)
        : new OpenRouterProvider(config.openrouterApiKey, () => config.openrouterModel);
    // Batched via reduceAllProposals (same CHUNKS_PER_REDUCE_BATCH path
    // extractAndReduce uses for a live extraction) rather than one raw
    // reduceSessionFacts call — a session's full proposal/relation set can
    // overflow the reducer's token budget in a single shot — a 37-chunk
    // session did exactly this on 2026-09-25.
    const before = await graphManager.load(campaignId);
    const graph = await reduceAllProposals(llm, graphManager, campaignId, sessionId, proposals, relations, reducerPrompt, reduceModel, roster, language, recordCall, recordCost);
    const newNodeCount = graph.nodes.length - before.nodes.length;
    const newEdgeCount = graph.edges.length - before.edges.length;
    console.log(`Merged ${newNodeCount} new node(s), ${newEdgeCount} new edge(s) (graph totals: ${before.nodes.length}->${graph.nodes.length} nodes, ${before.edges.length}->${graph.edges.length} edges).`);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
