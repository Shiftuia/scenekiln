// Reruns/reanalyzes one Stage against a saved or fresh input, per ADR 0002
// §5's shared convention (same "never billed unless --paid" rule
// facts-rebuild.ts already established).
//
// Usage:
//   npm run pipeline:rerun -- --stage <id> --session <slug> [--campaign <campaignId>] [--chunk <index>] [--from-saved] [--paid]
//
// --stage:      one of transcribe | scene | prompt | image | story | graph-ask
// --session:    game_sessions.slug (chunk stages: which session the chunk
//               belongs to; graph-ask: only used to resolve --campaign when
//               it's omitted, same lookup facts-rebuild.ts uses)
// --chunk:      chunk index within the session (required for transcribe/
//               scene/prompt/image; ignored for graph-ask)
// --question:   the question text (required for graph-ask)
// --from-saved: replay the latest successful stage_results row for this
//               exact (scope, stage, version, input) instead of calling the
//               provider — the input must match exactly (same chunk, same
//               transcript/analysis) or there's nothing to replay.
// --paid:       the ONLY way this script's calls are billed; without it the
//               call is a dry run (prints what would be sent, no provider
//               call, no stage_results/generation_costs write). Ignores
//               PAID_CALLS_ENABLED in the environment, same as
//               facts-rebuild.ts (see its own doc comment for why).
import pg from "pg";
import { config } from "../src/config.js";
import { createPool } from "../src/db/pool.js";
import { OpenRouterProvider } from "../src/llm/openrouter.js";
import { GroqProvider } from "../src/llm/groq.js";
import type { LLMProvider } from "../src/llm/provider.js";
import { OpenRouterTranscriptionProvider } from "../src/transcription/openrouter.js";
import { OpenRouterDiarizedTranscriptionProvider } from "../src/transcription/openrouter-diarized.js";
import { GroqTranscriptionProvider } from "../src/transcription/groq.js";
import type { TranscriptionProvider } from "../src/transcription/provider.js";
import { OpenRouterImageProvider } from "../src/image/openrouter.js";
import { getPrompts, loadPromptFile } from "../src/llm/prompts.js";
import { pathForKey } from "../src/session/session-manager.js";
import { runStage } from "../src/pipelines/core/runner.js";
import type { StageContext } from "../src/pipelines/core/context.js";
import type { StageScope } from "../src/pipelines/core/results.js";
import { makeTranscribeStage } from "../src/pipelines/chunk/transcribe.stage.js";
import { makeSceneStage } from "../src/pipelines/chunk/scene.stage.js";
import { makePromptStage } from "../src/pipelines/chunk/prompt.stage.js";
import { makeImageStage } from "../src/pipelines/chunk/image.stage.js";
import { makeStoryStage, type StoryLog } from "../src/pipelines/chunk/story.stage.js";
import { graphAskStage } from "../src/pipelines/campaign/graph-ask.stage.js";
import { CampaignGraphManager } from "../src/facts/graph-manager.js";
import { openRouterUserId } from "../src/openrouter/user.js";
import { DEFAULT_CAMPAIGN_LANGUAGE } from "../src/types.js";

const { Pool } = pg;
void Pool; // createPool() already wraps pg.Pool construction; kept imported for parity with facts-rebuild.ts's style, unused directly.

type StageId = "transcribe" | "scene" | "prompt" | "image" | "story" | "graph-ask";
const STAGE_IDS: StageId[] = ["transcribe", "scene", "prompt", "image", "story", "graph-ask"];

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 ? process.argv[i + 1] : undefined;
}
const fromSaved = process.argv.includes("--from-saved");
const paid = process.argv.includes("--paid");
// The only place this script's paid-calls switch is set — deliberately
// ignoring whatever PAID_CALLS_ENABLED happens to be in the environment
// (see facts-rebuild.ts's own doc comment for the incident this guards
// against).
config.paidCallsEnabled = paid;

function makeLlm(): LLMProvider {
  return config.llmProvider === "groq"
    ? new GroqProvider(config.groqApiKey, () => config.groqLlmModel)
    : new OpenRouterProvider(config.openrouterApiKey, () => config.openrouterModel);
}

function makeTranscription(): TranscriptionProvider {
  if (config.transcriptionProvider === "groq") return new GroqTranscriptionProvider(config.groqApiKey, () => config.transcriptionModel);
  if (config.transcriptionProvider === "openrouter") return new OpenRouterTranscriptionProvider(config.openrouterApiKey, () => config.transcriptionModel);
  return new OpenRouterDiarizedTranscriptionProvider(config.openrouterApiKey, () => config.transcriptionModel, { log: (m) => console.log(`[transcription] ${m}`) });
}

async function loadChunkScope(pool: pg.Pool, sessionSlug: string, chunkIndex: number, campaignIdArg: string | undefined): Promise<{ scope: StageScope; campaignId: string; language: string }> {
  let campaignId = campaignIdArg;
  if (!campaignId) {
    const rows = await pool.query<{ campaign_id: string }>(`SELECT DISTINCT campaign_id FROM game_sessions WHERE slug = $1`, [sessionSlug]);
    if (rows.rowCount === 0) throw new Error(`No session found with slug "${sessionSlug}"`);
    if (rows.rowCount! > 1) throw new Error(`Session slug "${sessionSlug}" exists in ${rows.rowCount} campaigns — pass --campaign to disambiguate`);
    campaignId = rows.rows[0].campaign_id;
  }
  const sessionRes = await pool.query<{ id: string }>(`SELECT id FROM game_sessions WHERE campaign_id = $1 AND slug = $2`, [campaignId, sessionSlug]);
  if (sessionRes.rowCount === 0) throw new Error(`Session "${sessionSlug}" not found in campaign ${campaignId}`);
  const sessionId = Number(sessionRes.rows[0].id);
  const campaignRes = await pool.query<{ language: string }>(`SELECT language FROM campaigns WHERE id = $1`, [campaignId]);
  if (campaignRes.rowCount === 0) throw new Error(`Unknown campaign: ${campaignId}`);
  return { scope: { campaignId, sessionId, chunkIndex }, campaignId, language: campaignRes.rows[0].language };
}

const scriptCtx = (llm: LLMProvider): StageContext => ({ llm, resolveModel: () => undefined, logger: (m, l = "info") => console.log(`[${l}] ${m}`), now: () => new Date() });

async function runTranscribe(pool: pg.Pool, sessionSlug: string, chunkIndex: number, campaignIdArg?: string) {
  const { scope, language } = await loadChunkScope(pool, sessionSlug, chunkIndex, campaignIdArg);
  const chunkRes = await pool.query<{ audio_key: string | null }>(`SELECT audio_key FROM chunks WHERE session_id = $1 AND index = $2`, [scope.sessionId, chunkIndex]);
  if (chunkRes.rowCount === 0) throw new Error(`No chunk ${chunkIndex} found for session "${sessionSlug}"`);
  const audioKey = chunkRes.rows[0].audio_key;
  if (!audioKey) throw new Error(`Chunk ${chunkIndex} has no stored audio (audio_key is null) — nothing to transcribe`);
  const audioPath = pathForKey(config.campaignsDir, audioKey);
  const format = audioPath.split(".").pop()?.toLowerCase() ?? "wav";
  if (!paid) {
    console.log(`Dry run: would transcribe ${audioPath} (format=${format}, language=${language ?? DEFAULT_CAMPAIGN_LANGUAGE}). Pass --paid to actually call the provider.`);
    return;
  }
  const llm = makeLlm();
  const stage = makeTranscribeStage(makeTranscription());
  const result = await runStage(stage, { audioPath, format, language: language ?? DEFAULT_CAMPAIGN_LANGUAGE }, scope, scriptCtx(llm), {
    pool, costCallType: "stt", forceRerun: !fromSaved, forceRecordCost: true,
  });
  console.log(JSON.stringify(result, null, 2));
}

async function runScene(pool: pg.Pool, sessionSlug: string, chunkIndex: number, campaignIdArg?: string) {
  const { scope, language } = await loadChunkScope(pool, sessionSlug, chunkIndex, campaignIdArg);
  const chunkRes = await pool.query<{ transcript_key: string | null }>(`SELECT transcript_key FROM chunks WHERE session_id = $1 AND index = $2`, [scope.sessionId, chunkIndex]);
  if (chunkRes.rowCount === 0) throw new Error(`No chunk ${chunkIndex} found for session "${sessionSlug}"`);
  const transcriptKey = chunkRes.rows[0].transcript_key;
  if (!transcriptKey) throw new Error(`Chunk ${chunkIndex} has no stored transcript (transcript_key is null) — nothing to analyze`);
  const { readFile } = await import("node:fs/promises");
  const transcript = await readFile(pathForKey(config.campaignsDir, transcriptKey), "utf-8");
  const roster = await pool.query<{ name: string }>(`SELECT data->>'name' AS name FROM characters WHERE campaign_id = $1`, [scope.campaignId]);
  if (!paid) {
    console.log(`Dry run: would re-run the scene stage on chunk ${chunkIndex}'s saved transcript (${transcript.length} chars). Pass --paid to actually call the provider.`);
    return;
  }
  const llm = makeLlm();
  const stage = makeSceneStage(getPrompts().analyst);
  const result = await runStage(
    stage,
    { transcript, characters: roster.rows.map((r) => ({ name: r.name, description: "" })), language: language ?? DEFAULT_CAMPAIGN_LANGUAGE },
    scope,
    scriptCtx(llm),
    { pool, costCallType: "analyst", forceRerun: !fromSaved, forceRecordCost: true },
  );
  console.log(JSON.stringify(result, null, 2));
}

async function runPrompt(pool: pg.Pool, sessionSlug: string, chunkIndex: number, campaignIdArg?: string) {
  const { scope } = await loadChunkScope(pool, sessionSlug, chunkIndex, campaignIdArg);
  const chunkRes = await pool.query<{ analysis: { current_scene: unknown } | null }>(`SELECT analysis FROM chunks WHERE session_id = $1 AND index = $2`, [scope.sessionId, chunkIndex]);
  if (chunkRes.rowCount === 0) throw new Error(`No chunk ${chunkIndex} found for session "${sessionSlug}"`);
  const analysis = chunkRes.rows[0].analysis;
  if (!analysis?.current_scene) throw new Error(`Chunk ${chunkIndex} has no saved analysis — run --stage scene first`);
  if (!paid) {
    console.log(`Dry run: would re-run the prompt stage on chunk ${chunkIndex}'s saved scene state. Pass --paid to actually call the provider.`);
    return;
  }
  const llm = makeLlm();
  const stage = makePromptStage(getPrompts().writer);
  const result = await runStage(stage, { scene: analysis.current_scene as never }, scope, scriptCtx(llm), {
    pool, costCallType: "prompt_writer", forceRerun: !fromSaved, forceRecordCost: true,
  });
  console.log(JSON.stringify(result, null, 2));
}

async function runImage(pool: pg.Pool, sessionSlug: string, chunkIndex: number, campaignIdArg?: string) {
  const { scope } = await loadChunkScope(pool, sessionSlug, chunkIndex, campaignIdArg);
  const chunkRes = await pool.query<{ composed_image_prompt: string | null }>(`SELECT composed_image_prompt FROM chunks WHERE session_id = $1 AND index = $2`, [scope.sessionId, chunkIndex]);
  if (chunkRes.rowCount === 0) throw new Error(`No chunk ${chunkIndex} found for session "${sessionSlug}"`);
  const prompt = chunkRes.rows[0].composed_image_prompt;
  if (!prompt) throw new Error(`Chunk ${chunkIndex} has no saved composed image prompt — run the scene/prompt stages first`);
  if (!paid) {
    console.log(`Dry run: would re-run the image stage with chunk ${chunkIndex}'s saved composed prompt:\n${prompt}\nPass --paid to actually call the provider.`);
    return;
  }
  const llm = makeLlm();
  const image = new OpenRouterImageProvider(() => Promise.resolve(config.openrouterApiKey), () => config.imageModel);
  const stage = makeImageStage(image);
  const result = await runStage(
    stage,
    { chunkId: `chunk-${String(chunkIndex).padStart(3, "0")}`, prompt, aspectRatio: "16:9", referenceImages: [], openRouterUser: openRouterUserId(), ownerId: undefined, allowBlood: true },
    scope,
    scriptCtx(llm),
    { pool, costCallType: "image", forceRerun: !fromSaved, forceRecordCost: true },
  );
  const { imageBuffer, ...restResult } = result.output.result;
  console.log(JSON.stringify({ ...result, output: { ...result.output, result: { ...restResult, imageBuffer: `<${imageBuffer.length} bytes>` } } }, null, 2));
}

async function runStory(pool: pg.Pool, sessionSlug: string, chunkIndex: number, campaignIdArg?: string) {
  const { scope, campaignId, language } = await loadChunkScope(pool, sessionSlug, chunkIndex, campaignIdArg);
  const chunkRes = await pool.query<{ transcript_key: string | null; analysis: { current_scene?: { location?: string } } | null }>(
    `SELECT transcript_key, analysis FROM chunks WHERE session_id = $1 AND index = $2`,
    [scope.sessionId, chunkIndex],
  );
  if (chunkRes.rowCount === 0) throw new Error(`No chunk ${chunkIndex} found for session "${sessionSlug}"`);
  const { transcript_key: transcriptKey, analysis } = chunkRes.rows[0];
  if (!transcriptKey) throw new Error(`Chunk ${chunkIndex} has no stored transcript (transcript_key is null) — nothing to summarize`);
  const { readFile } = await import("node:fs/promises");
  const transcript = await readFile(pathForKey(config.campaignsDir, transcriptKey), "utf-8");
  const roster = await pool.query<{ name: string; description: string; playerName: string | null }>(
    `SELECT data->>'name' AS name, data->>'description' AS description, data->>'playerName' AS "playerName" FROM characters WHERE campaign_id = $1`,
    [campaignId],
  );
  const previousRes = chunkIndex > 0
    ? await pool.query<{ analysis: { story?: StoryLog } | null }>(`SELECT analysis FROM chunks WHERE session_id = $1 AND index = $2`, [scope.sessionId, chunkIndex - 1])
    : undefined;
  const previous = previousRes?.rows[0]?.analysis?.story;
  if (!paid) {
    console.log(`Dry run: would re-run the story stage on chunk ${chunkIndex}'s saved transcript (${transcript.length} chars). Pass --paid to actually call the provider.`);
    return;
  }
  const llm = makeLlm();
  const stage = makeStoryStage(loadPromptFile("story"));
  const result = await runStage(
    stage,
    {
      transcript,
      roster: roster.rows.map((r) => ({ name: r.name, description: r.description, playerName: r.playerName ?? undefined })),
      location: analysis?.current_scene?.location ?? "",
      previous,
      language: language ?? DEFAULT_CAMPAIGN_LANGUAGE,
      model: config.storyModel,
      openRouterUser: openRouterUserId(),
    },
    scope,
    scriptCtx(llm),
    { pool, costCallType: "story", forceRerun: !fromSaved, forceRecordCost: true },
  );
  // Unlike transcribe/scene/prompt/image above, story's saved output is
  // read straight back by facts:rebuild --fresh-map (session-facts.ts's
  // chunkFactInput reads chunks.analysis.story) — replaying/re-running it
  // here without writing it back to the chunks row would leave the reanalysis
  // invisible to the very rebuild it's meant to feed.
  await pool.query(
    `UPDATE chunks SET analysis = COALESCE(analysis, '{}'::jsonb) || jsonb_build_object('story', $3::jsonb) WHERE session_id = $1 AND index = $2`,
    [scope.sessionId, chunkIndex, JSON.stringify(result.output)],
  );
  console.log(JSON.stringify(result, null, 2));
}

async function runGraphAsk(pool: pg.Pool, sessionSlug: string | undefined, question: string | undefined, campaignIdArg: string | undefined) {
  if (!question) throw new Error("--stage graph-ask requires --question");
  let campaignId = campaignIdArg;
  if (!campaignId) {
    if (!sessionSlug) throw new Error("--stage graph-ask requires --campaign, or --session to resolve one");
    const rows = await pool.query<{ campaign_id: string }>(`SELECT DISTINCT campaign_id FROM game_sessions WHERE slug = $1`, [sessionSlug]);
    if (rows.rowCount === 0) throw new Error(`No session found with slug "${sessionSlug}"`);
    if (rows.rowCount! > 1) throw new Error(`Session slug "${sessionSlug}" exists in ${rows.rowCount} campaigns — pass --campaign to disambiguate`);
    campaignId = rows.rows[0].campaign_id;
  }
  const campaignRes = await pool.query<{ language: string }>(`SELECT language FROM campaigns WHERE id = $1`, [campaignId]);
  if (campaignRes.rowCount === 0) throw new Error(`Unknown campaign: ${campaignId}`);
  if (!paid) {
    console.log(`Dry run: would ask campaign ${campaignId}'s graph: "${question}". Pass --paid to actually call the provider.`);
    return;
  }
  const graphManager = new CampaignGraphManager(pool);
  const graph = await graphManager.load(campaignId);
  const llm = makeLlm();
  const result = await runStage(
    graphAskStage,
    { graph, question, language: campaignRes.rows[0].language },
    { campaignId },
    scriptCtx(llm),
    { pool, costCallType: "graph_qa", forceRerun: !fromSaved, forceRecordCost: true },
  );
  console.log(JSON.stringify(result, null, 2));
}

async function main() {
  const stage = arg("stage") as StageId | undefined;
  if (!stage || !STAGE_IDS.includes(stage)) {
    console.error(`Usage: pipeline:rerun -- --stage <${STAGE_IDS.join("|")}> --session <slug> [--campaign <campaignId>] [--chunk <index>] [--question <text>] [--from-saved] [--paid]`);
    process.exit(1);
  }
  const sessionSlug = arg("session");
  const campaignId = arg("campaign");
  const chunkArg = arg("chunk");
  const question = arg("question");
  const pool = createPool();
  try {
    if (stage === "graph-ask") {
      await runGraphAsk(pool, sessionSlug, question, campaignId);
      return;
    }
    if (!sessionSlug) throw new Error(`--stage ${stage} requires --session`);
    if (chunkArg === undefined) throw new Error(`--stage ${stage} requires --chunk <index>`);
    const chunkIndex = Number.parseInt(chunkArg, 10);
    if (!Number.isInteger(chunkIndex)) throw new Error(`--chunk must be an integer, got "${chunkArg}"`);
    if (stage === "transcribe") await runTranscribe(pool, sessionSlug, chunkIndex, campaignId);
    else if (stage === "scene") await runScene(pool, sessionSlug, chunkIndex, campaignId);
    else if (stage === "prompt") await runPrompt(pool, sessionSlug, chunkIndex, campaignId);
    else if (stage === "image") await runImage(pool, sessionSlug, chunkIndex, campaignId);
    else if (stage === "story") await runStory(pool, sessionSlug, chunkIndex, campaignId);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
