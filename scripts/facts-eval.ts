import { readFile } from "node:fs/promises";
import path from "node:path";
import pg from "pg";
import { config } from "../src/config.js";
import { CampaignGraphManager } from "../src/facts/graph-manager.js";
import { evaluateFacts, evaluateStageRecall, type GoldenSet } from "../src/facts/eval.js";

const option = (name: string) => {
  const index = process.argv.indexOf(name);
  return index < 0 ? undefined : process.argv[index + 1];
};

interface StoryEvent { who?: string[]; target?: string | null; new_entities?: { name: string }[]; speakers?: { character: string | null }[] }

/** Every name a chunk's saved story stage output mentions: event participants/targets, new_entities, and speakers it resolved to a character — the vocabulary the map step sees as "SEGMENT SUMMARY" (see extraction.ts mapChunk). */
function storyMentions(story: { events?: { who?: string[]; target?: string | null }[]; new_entities?: { name: string }[]; speakers?: { character: string | null }[] }): string[] {
  return [
    ...(story.events ?? []).flatMap((e) => [...(e.who ?? []), ...(e.target ? [e.target] : [])]),
    ...(story.new_entities ?? []).map((e) => e.name),
    ...(story.speakers ?? []).map((s) => s.character).filter((c): c is string => !!c),
  ];
}

/** Every name a map-step raw LLM response proposed — entities plus relation endpoints (see FactExtractionOutputSchema). Returns [] for a response that didn't parse (counted as 0 recall for that chunk, same as the real pipeline treating it as a dropped chunk). */
function mapMentions(rawResponse: string): string[] {
  try {
    const parsed = JSON.parse(rawResponse) as { entities?: { name: string }[]; relations?: { from: string; to: string }[] };
    return [...(parsed.entities ?? []).map((e) => e.name), ...(parsed.relations ?? []).flatMap((r) => [r.from, r.to])];
  } catch {
    return [];
  }
}

async function main() {
  const campaign = option("--campaign");
  const stage = option("--stage") ?? "final";
  if (!campaign || campaign.startsWith("--")) throw new Error("Usage: npm run facts:eval -- --campaign <id> [--golden <path>] [--stage story|map|final]");
  if (!["story", "map", "final"].includes(stage)) throw new Error('--stage must be one of: story, map, final');
  const goldenPath = option("--golden") ?? process.env.SCENEKILN_GOLDEN_SET ?? path.join(process.cwd(), "test-data", "graph-golden-set.json");
  const golden = JSON.parse(await readFile(goldenPath, "utf8")) as GoldenSet & { campaign_id?: string; sessions?: Record<string, string> };
  if (!Array.isArray(golden.nodes) || !Array.isArray(golden.edges) || !Array.isArray(golden.not_nodes)) throw new Error("Invalid golden set");
  if (golden.campaign_id && golden.campaign_id !== campaign) throw new Error("Golden set belongs to a different campaign");
  const pool = new pg.Pool({ connectionString: config.databaseUrl });
  try {
    if (stage === "final") {
      const result = evaluateFacts(await new CampaignGraphManager(pool).load(campaign), golden);
      console.table({
        nodes: `${result.nodeRecall.found}/${result.nodeRecall.total}`,
        coreEdges: `${result.core.found}/${result.core.total}`,
        niceEdges: `${result.nice.found}/${result.nice.total}`,
        crossSession: `${result.crossSession.found}/${result.crossSession.total}`,
        noisyNodes: result.noisyNodes.length,
        duplicates: result.duplicates.length,
      });
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    if (!golden.sessions) throw new Error("Golden set has no \"sessions\" map (session-alias -> db slug) — required for --stage story|map");
    const sessionsRes = await pool.query<{ id: number; slug: string }>(
      `SELECT id, slug FROM game_sessions WHERE campaign_id = $1 AND deleted_at IS NULL`,
      [campaign],
    );
    const idBySlug = new Map(sessionsRes.rows.map((r) => [r.slug, r.id]));
    const mentionsByChunk = new Map<string, string[]>();
    if (stage === "story") {
      const chunksRes = await pool.query<{ session_id: number; index: number; story: StoryEvent | null }>(
        `SELECT session_id, index, analysis->'story' AS story FROM chunks WHERE session_id = ANY($1)`,
        [[...idBySlug.values()]],
      );
      const slugById = new Map([...idBySlug.entries()].map(([slug, id]) => [id, slug]));
      for (const row of chunksRes.rows) {
        if (!row.story) continue;
        const slug = slugById.get(row.session_id);
        if (!slug) continue;
        mentionsByChunk.set(`${slug}|chunk-${String(row.index + 1).padStart(3, "0")}`, storyMentions(row.story));
      }
    } else {
      const callsRes = await pool.query<{ session_id: string; chunk_id: string | null; raw_response: string }>(
        `SELECT session_id, chunk_id, raw_response FROM fact_extraction_calls WHERE campaign_id = $1 AND step = 'map' AND session_id = ANY($2)`,
        [campaign, [...idBySlug.keys()]],
      );
      for (const row of callsRes.rows) {
        if (!row.chunk_id) continue;
        mentionsByChunk.set(`${row.session_id}|${row.chunk_id}`, mapMentions(row.raw_response));
      }
    }
    const result = evaluateStageRecall(golden, golden.sessions, mentionsByChunk);
    console.table({ [`${stage}CoreRecall`]: `${result.found}/${result.total}` });
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await pool.end();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
