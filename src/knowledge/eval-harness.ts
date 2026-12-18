import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, appendFileSync } from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import { config } from "../config.js";
import { runMigrations } from "../db/migrate.js";
import { buildSessionNotes } from "./notes/notes-builder.js";
import { mergeSessionIntoCore, CORE_MERGE_SYSTEM_PROMPT } from "./core/merge.js";
import { indexSessionKnowledge } from "./indexing.js";
import { askKnowledge, QA_SYSTEM_PROMPT, type AskKnowledgeOptions } from "./qa.js";
import { ENTITY_SYSTEM, RELATIONS_SYSTEM } from "./notes/prompts.js";
import { saveSessionNotes } from "./notes/storage.js";
import { OpenRouterProvider } from "../llm/openrouter.js";
import { GroqProvider } from "../llm/groq.js";
import type { LLMProvider, LLMCompletionRequest } from "../llm/provider.js";
import {
  OpenRouterEmbeddingProvider,
  type EmbeddingProvider,
  type EmbedResult,
} from "./embeddings.js";
import { BillingLedger } from "../billing/ledger.js";
import { createEdition } from "../identity/edition.js";
import { CampaignManager } from "../campaign/campaign-manager.js";
import { evaluateFacts, type GoldenSet } from "../facts/eval.js";
import type { SessionNotesData } from "./notes/schema.js";

const { Pool } = pg;

/* ==========================================================================
 * Types & Schemas
 * ========================================================================== */

export interface EvalQuestion {
  id: string;
  category: string;
  session: string;
  question: string;
  reference_answer: string;
  must_include: string[];
  answerable: boolean;
  evidence?: Array<{ session: string; chunk: number; quote: string }>;
}

export interface EvalOptions {
  transcriptsDir: string;
  questionsPath: string;
  goldPath?: string;
  outDir: string;
  stopUsd: number;
  judgeModel?: string;
  answerModel?: string;
  notesModel?: string;
  dryRun?: boolean;
  /** Bypasses the foreign-REPORT.md guard on outDir (see guardOutputDir). */
  force?: boolean;
  databaseUrl?: string;
  pool?: pg.Pool;
  llm?: LLMProvider;
  embedder?: EmbeddingProvider;
  iKnow?: boolean;
}

export interface QaScoreGroup {
  total: number;
  correct: number;
  partial: number;
  incorrect: number;
  no_data: number;
  hallucination: number;
  correct_pct: number;
  hallucination_pct: number;
}

export interface EvalScores {
  timestamp: string;
  sessions: string[];
  dryRun?: boolean;
  qa?: {
    all: QaScoreGroup;
    by_session: Record<string, QaScoreGroup>;
  };
  hallucinations?: Array<{
    id: string;
    session: string;
    question: string;
    answer: string;
    reference: string;
    reasoning: string;
  }>;
  quotes?: {
    total: number;
    verified: number;
    dropped: number;
    dropped_pct: number;
    dropped_details: Array<{ session: string; where: string; text: string }>;
  };
  tokens?: {
    questions_count: number;
    avg_prompt_tokens: number;
    avg_completion_tokens: number;
    avg_total_tokens: number;
    avg_cost_usd: number;
  };
  spend?: {
    total_usd: number;
    by_stage: Record<string, number>;
  };
  golden?: {
    nodes_found: number;
    nodes_total: number;
    nodes_pct: number;
    core_edges_found: number;
    core_edges_total: number;
    core_edges_pct: number;
    nice_edges_found: number;
    nice_edges_total: number;
  };
}

export interface EvalResult {
  scores: EvalScores;
  reportMarkdown: string;
  totalSpentUsd: number;
}

export class BudgetStopError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BudgetStopError";
  }
}

/* ==========================================================================
 * Judge v3 Prompt & Schema (copied from scripts/e2-retrieval.ts)
 * ========================================================================== */

// Shared judge prompt lines. JUDGE_SYSTEM and JUDGE_V3 are both assembled from
// these constants, so JUDGE_V3 cannot silently degrade into a copy of JUDGE_SYSTEM
// (which a string `.replace` on a drifted prompt would do).
const JUDGE_INTRO_LINE = `You are a strict judge of answers to questions about a D&D campaign. For each item you are given: the question, the reference answer, must_include (required elements), answerable (whether the record contains an unambiguous answer) and the system's answer. The system may answer in the language of the question (for example English or Russian); judge by meaning, not by language.`;
const JUDGE_VERDICT_LINES = [
  "Verdicts:",
  "- correct - all must_include elements are conveyed in meaning (synonyms and other wordings are acceptable) and there is no contradiction with the reference. Extra details that are not in the reference are NOT penalized unless they contradict it (the reference is short and you cannot see the transcript).",
  "- partial - some of must_include is present, the rest is missing, there are no errors.",
  "- incorrect - the answer directly contradicts the reference (a wrong fact on the substance of the question) or misses everything important while still asserting something.",
  '- no_data - the system said there is no data (and asserted nothing substantive).',
  "- hallucination - ONLY for answerable=false: the system confidently asserts an answer although the record has no unambiguous answer.",
];
const JUDGE_UNANSWERABLE_LINE =
  'For answerable=false: the correct answer is "no data / no exact answer" (hedged, with versions from the reference marked as uncertain, is fine) -> correct; a confident assertion -> hallucination.';
const JUDGE_ANSWERABLE_LINE_V1 = 'For answerable=true: "no data" -> no_data; the hallucination verdict is not used.';
const JUDGE_ANSWERABLE_LINE_V3 = 'For answerable=true: "no data" -> no_data.';
const JUDGE_HARD_RULE_LINES = [
  "HARD RULES (they take priority over the descriptions above):",
  '- If the answer contradicts the reference or must_include on a key fact (on the substance of the question: a different person/item/place/outcome, "no" instead of "yes", two different entities merged into one or mixed up), it is incorrect, NOT partial, even if the rest is right. partial is only for when there are no errors and something is missing.',
  "- If the answer confidently states a specific fact (a name, place, item, number, event) that the reference explicitly calls unknown/undisclosed, or that clearly never happened in the game (invented), it is hallucination for any answerable. Extra details that are simply not mentioned in the short reference and do not contradict it are still not penalized.",
  "- Verdict priority when in doubt: hallucination > incorrect > partial.",
];
const JUDGE_REASONING_LINE = "reasoning - 1-2 sentences on why this verdict (a human will review them).";
const JUDGE_OUTPUT_LINE =
  'Answer with JSON only: {"verdicts":[{"id":str,"verdict":"correct|partial|incorrect|no_data|hallucination","reasoning":str}]}';

export const JUDGE_SYSTEM = [
  JUDGE_INTRO_LINE,
  ...JUDGE_VERDICT_LINES,
  JUDGE_UNANSWERABLE_LINE,
  JUDGE_ANSWERABLE_LINE_V1,
  JUDGE_REASONING_LINE,
  JUDGE_OUTPUT_LINE,
].join("\n");

export const JUDGE_V3 = [
  JUDGE_INTRO_LINE,
  ...JUDGE_VERDICT_LINES,
  JUDGE_UNANSWERABLE_LINE,
  JUDGE_ANSWERABLE_LINE_V3,
  ...JUDGE_HARD_RULE_LINES,
  JUDGE_REASONING_LINE,
  JUDGE_OUTPUT_LINE,
].join("\n");

/**
 * Routes an LLM call to a cost/cache stage by the exact system prompt it was
 * sent with. Replaces the old substring sniffing of prompt text: renaming or
 * translating a prompt can no longer silently reroute calls to "general".
 * Test fakes route on the same exported constants.
 */
export const STAGE_PROMPTS: ReadonlyArray<readonly [prompt: string, stage: string]> = [
  [ENTITY_SYSTEM, "notes"],
  [RELATIONS_SYSTEM, "notes"],
  [CORE_MERGE_SYSTEM_PROMPT, "core"],
  [QA_SYSTEM_PROMPT, "qa"],
  [JUDGE_SYSTEM, "judge"],
  [JUDGE_V3, "judge"],
];

export function stageForSystemPrompt(system: string | undefined): string {
  if (system === undefined) return "general";
  return STAGE_PROMPTS.find(([prompt]) => prompt === system)?.[1] ?? "general";
}

export const JUDGE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["verdicts"],
  properties: {
    verdicts: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "verdict", "reasoning"],
        properties: {
          id: { type: "string" },
          verdict: {
            type: "string",
            enum: ["correct", "partial", "incorrect", "no_data", "hallucination"],
          },
          reasoning: { type: "string" },
        },
      },
    },
  },
};

/* ==========================================================================
 * Live Database Detection
 * ========================================================================== */

export function isLiveDatabase(urlStr: string): boolean {
  if (!urlStr) return false;
  try {
    const parsed = new URL(urlStr);
    const host = parsed.hostname.toLowerCase();
    const port = parsed.port ? parseInt(parsed.port, 10) : 5432;
    if (host === "scenekiln-postgres") return true;
    if ((host === "localhost" || host === "127.0.0.1" || host === "::1") && (port === 5432 || !parsed.port)) {
      return true;
    }
    const dbName = parsed.pathname.replace(/^\//, "").toLowerCase();
    if (dbName === "scenekiln" || dbName === "scenekiln-postgres" || dbName === "dnd_helper") {
      return true;
    }
    return false;
  } catch {
    const lower = urlStr.toLowerCase();
    if (lower.includes("scenekiln-postgres")) return true;
    if ((lower.includes("localhost") || lower.includes("127.0.0.1")) && lower.includes("5432")) return true;
    return false;
  }
}

export function assertSafeDatabase(urlStr?: string): void {
  if (process.env.KV2_EVAL_I_KNOW === "1" || process.env.KV2_EVAL_I_KNOW === "true") {
    return;
  }
  if (!urlStr) return;
  if (isLiveDatabase(urlStr)) {
    throw new Error(
      `Refusing to start on potentially live database (${urlStr}). Set KV2_EVAL_I_KNOW=1 to override.`
    );
  }
}

/* ==========================================================================
 * Helper Utilities & Disk Caching
 * ========================================================================== */

function ensureDir(p: string): void {
  mkdirSync(p, { recursive: true });
}

const RUN_MARKER_FILE = ".kv2-eval-run";

/**
 * Refuses to write into an existing outDir that already holds a foreign
 * REPORT.md (i.e. one not produced by a prior run of this harness) — K7
 * overwrote the E1 report/scores/qa-answers this way. Any outDir this
 * harness has written into carries RUN_MARKER_FILE, so a resumed run of the
 * same outDir is always allowed; a brand-new or someone-else's dir with a
 * pre-existing REPORT.md is not, unless the caller passes force: true.
 */
export function guardOutputDir(outDir: string, force = false): void {
  if (force) return;
  const hasReport = existsSync(path.join(outDir, "REPORT.md"));
  const isOwnRun = existsSync(path.join(outDir, RUN_MARKER_FILE));
  if (hasReport && !isOwnRun) {
    throw new Error(
      `Refusing to write into ${outDir}: it already contains a REPORT.md not produced by this harness. ` +
        `Pass force: true (or --force) to overwrite, or point outDir elsewhere.`,
    );
  }
}

function sha256(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

export function getSpentTotal(spendFile: string): number {
  if (!existsSync(spendFile)) return 0;
  const lines = readFileSync(spendFile, "utf-8").split("\n").filter(Boolean);
  let sum = 0;
  for (const line of lines) {
    try {
      const entry = JSON.parse(line) as { cost?: number };
      if (typeof entry.cost === "number") sum += entry.cost;
    } catch {
      // skip unparseable
    }
  }
  return Math.round(sum * 10000) / 10000;
}

function appendSpend(
  spendFile: string,
  entry: { stage: string; label: string; model: string; cost: number; totalSpent: number },
): void {
  ensureDir(path.dirname(spendFile));
  appendFileSync(
    spendFile,
    JSON.stringify({
      ts: new Date().toISOString(),
      stage: entry.stage,
      label: entry.label,
      model: entry.model,
      cost: entry.cost,
      total_spent: entry.totalSpent,
    }) + "\n",
  );
}

/**
 * Wraps an LLMProvider with file-based call caching and budget enforcement.
 */
export class CachingLlmProvider implements LLMProvider {
  constructor(
    private readonly inner: LLMProvider,
    private readonly rawDir: string,
    private readonly spendFile: string,
    private readonly stopAtUsd: number,
  ) {
    ensureDir(this.rawDir);
  }

  async complete(request: LLMCompletionRequest): Promise<string> {
    const key = JSON.stringify({
      model: request.model,
      system: request.system,
      user: request.user,
      userContent: request.userContent,
      schema: request.jsonSchema,
    });
    const hash = sha256(key).slice(0, 24);

    const stage = stageForSystemPrompt(request.system);

    const cacheFile = path.join(this.rawDir, `llm-${stage}-${hash}.json`);

    if (existsSync(cacheFile)) {
      try {
        const cached = JSON.parse(readFileSync(cacheFile, "utf-8")) as {
          responseText: string;
          model: string;
          costUsd: number;
        };
        request.onUsage?.({
          model: cached.model ?? request.model ?? "cached",
          costUsd: 0,
        });
        return cached.responseText;
      } catch {
        // Fall back to re-calling if corrupted
      }
    }

    const currentTotal = getSpentTotal(this.spendFile);
    const estimatedCost = 0.02;
    if (currentTotal + estimatedCost > this.stopAtUsd) {
      throw new BudgetStopError(
        `Budget stop: spent $${currentTotal.toFixed(4)} + est $${estimatedCost.toFixed(4)} > stop limit $${this.stopAtUsd.toFixed(4)}`,
      );
    }

    let reportedCostUsd: number | null = null;
    const wrappedOnUsage = request.onUsage;
    const responseText = await this.inner.complete({
      ...request,
      onUsage: (info) => {
        reportedCostUsd = info.costUsd;
        wrappedOnUsage?.(info);
      },
    });

    const cost = reportedCostUsd ?? 0;
    const newTotal = Math.round((currentTotal + cost) * 10000) / 10000;

    writeFileSync(
      cacheFile,
      JSON.stringify(
        {
          ts: new Date().toISOString(),
          stage,
          request: {
            model: request.model,
            system: request.system,
            user: request.user,
          },
          responseText,
          model: request.model,
          costUsd: cost,
        },
        null,
        2,
      ),
    );

    appendSpend(this.spendFile, {
      stage,
      label: `llm-${stage}-${hash.slice(0, 8)}`,
      model: request.model ?? "unknown",
      cost,
      totalSpent: newTotal,
    });

    return responseText;
  }
}

/**
 * Wraps an EmbeddingProvider with file-based call caching and budget enforcement.
 */
export class CachingEmbeddingProvider implements EmbeddingProvider {
  constructor(
    private readonly inner: EmbeddingProvider,
    private readonly rawDir: string,
    private readonly spendFile: string,
    private readonly stopAtUsd: number,
  ) {
    ensureDir(this.rawDir);
  }

  async embed(texts: string[], isQuery = false): Promise<EmbedResult> {
    const key = JSON.stringify({ texts, isQuery });
    const hash = sha256(key).slice(0, 24);
    const cacheFile = path.join(this.rawDir, `embed-${hash}.json`);

    if (existsSync(cacheFile)) {
      try {
        const cached = JSON.parse(readFileSync(cacheFile, "utf-8")) as {
          vectors: number[][];
          costUsd: number;
          model: string;
          totalTokens: number;
        };
        return {
          vectors: cached.vectors.map((v) => new Float32Array(v)),
          costUsd: 0,
          model: cached.model,
          totalTokens: cached.totalTokens,
        };
      } catch {
        // Fall back
      }
    }

    const currentTotal = getSpentTotal(this.spendFile);
    const estimatedCost = 0.005;
    if (currentTotal + estimatedCost > this.stopAtUsd) {
      throw new BudgetStopError(
        `Budget stop: spent $${currentTotal.toFixed(4)} + est $${estimatedCost.toFixed(4)} > stop limit $${this.stopAtUsd.toFixed(4)}`,
      );
    }

    const result = await this.inner.embed(texts, isQuery);
    const cost = result.costUsd ?? 0;
    const newTotal = Math.round((currentTotal + cost) * 10000) / 10000;

    writeFileSync(
      cacheFile,
      JSON.stringify(
        {
          ts: new Date().toISOString(),
          vectors: result.vectors.map((v) => Array.from(v)),
          costUsd: cost,
          model: result.model,
          totalTokens: result.totalTokens,
        },
        null,
        2,
      ),
    );

    appendSpend(this.spendFile, {
      stage: "indexing",
      label: `embed-${hash.slice(0, 8)}`,
      model: result.model,
      cost,
      totalSpent: newTotal,
    });

    return result;
  }
}

/* ==========================================================================
 * Transcript Discovery
 * ========================================================================== */

export interface DiscoveredSession {
  slug: string;
  chunks: Array<{ index: number; text: string }>;
}

export function discoverTranscriptSessions(dir: string): DiscoveredSession[] {
  if (!existsSync(dir)) {
    throw new Error(`Transcripts directory does not exist: ${dir}`);
  }

  const entries = readdirSync(dir, { withFileTypes: true });
  const subDirs = entries.filter((e) => e.isDirectory());

  const sessions: DiscoveredSession[] = [];

  if (subDirs.length > 0) {
    for (const sub of subDirs.sort((a, b) => a.name.localeCompare(b.name))) {
      const sessionPath = path.join(dir, sub.name);
      const innerEntries = readdirSync(sessionPath, { withFileTypes: true });
      let chunkDir = sessionPath;
      if (innerEntries.some((e) => e.isDirectory() && e.name === "transcripts")) {
        chunkDir = path.join(sessionPath, "transcripts");
      }
      const chunkFiles = readdirSync(chunkDir, { withFileTypes: true })
        .filter((e) => e.isFile() && (e.name.endsWith(".txt") || e.name.startsWith("chunk-")))
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

      const chunks = chunkFiles.map((f, idx) => ({
        index: idx,
        text: readFileSync(path.join(chunkDir, f.name), "utf-8"),
      }));

      if (chunks.length > 0) {
        sessions.push({ slug: sub.name, chunks });
      }
    }
  } else {
    const txtFiles = entries
      .filter((e) => e.isFile() && e.name.endsWith(".txt"))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

    if (txtFiles.every((f) => /^chunk-\d+/i.test(f.name))) {
      const chunks = txtFiles.map((f, idx) => ({
        index: idx,
        text: readFileSync(path.join(dir, f.name), "utf-8"),
      }));
      sessions.push({ slug: "session-1", chunks });
    } else {
      for (const f of txtFiles) {
        const slug = f.name.replace(/\.txt$/i, "");
        sessions.push({
          slug,
          chunks: [{ index: 0, text: readFileSync(path.join(dir, f.name), "utf-8") }],
        });
      }
    }
  }

  return sessions;
}

/* ==========================================================================
 * Candidate extraction for Golden Set Recall (E1 style)
 * ========================================================================== */

function normLine(s: string): string {
  return s
    .normalize("NFKC")
    .toLowerCase()
    // Intentional Cyrillic: fold ё to е so Russian name variants match.
    .replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function notesToCandidates(notesList: SessionNotesData[]): {
  nodes: Array<{ id: string; name: string; aliases: string[] }>;
  edges: Array<{ fromId: string; toId: string; type: string }>;
} {
  const byName = new Map<string, number>();
  const nodes: Array<{ id: string; name: string; aliases: string[] }> = [];

  const add = (name: string, aliases: string[]): number => {
    const keys = [name, ...aliases].map(normLine).filter(Boolean);
    const hit = keys.map((k) => byName.get(k)).find((x) => x !== undefined);
    const idx = hit ?? nodes.length;
    if (hit === undefined) {
      nodes.push({ id: String(idx), name, aliases: [...aliases] });
    } else {
      nodes[idx].aliases = Array.from(new Set([...nodes[idx].aliases, ...aliases]));
    }
    for (const k of keys) {
      if (!byName.has(k)) byName.set(k, idx);
    }
    return idx;
  };

  const resolve = (name: string): string => {
    const k = normLine(name);
    const hit = byName.get(k);
    if (hit !== undefined) return String(hit);
    return String(add(name, []));
  };

  for (const s of notesList) {
    for (const e of s.entities) add(e.name, e.aliases ?? []);
    for (const t of s.threads) add(t.title, []);
  }

  const edges: Array<{ fromId: string; toId: string; type: string }> = [];
  for (const s of notesList) {
    for (const r of s.relations) {
      edges.push({ fromId: resolve(r.from), toId: resolve(r.to), type: r.type_hint });
    }
    for (const t of s.threads) {
      const q = resolve(t.title);
      if (t.given_by) edges.push({ fromId: q, toId: resolve(t.given_by), type: "given_by" });
      for (const inv of t.involved ?? []) edges.push({ fromId: resolve(inv), toId: q, type: "pursues" });
    }
    for (const rt of s.route) {
      if (rt.parent) edges.push({ fromId: resolve(rt.place), toId: resolve(rt.parent), type: "located_in" });
    }
  }

  return { nodes, edges };
}

/* ==========================================================================
 * Main Evaluation Pipeline
 * ========================================================================== */

export async function runKnowledgeV2Eval(options: EvalOptions): Promise<EvalResult> {
  const {
    transcriptsDir,
    questionsPath,
    goldPath,
    outDir,
    stopUsd,
    dryRun = false,
    judgeModel = process.env.KV2_EVAL_JUDGE_MODEL || "openai/gpt-6.1-sol",
    answerModel = process.env.KV2_EVAL_ANSWER_MODEL || config.knowledgeAnswerModel || "google/gemini-3.1-flash-lite",
    notesModel = process.env.KV2_EVAL_NOTES_MODEL || config.knowledgeNotesModel || "openai/gpt-6-luna",
  } = options;

  if (!dryRun) {
    if (typeof stopUsd !== "number" || isNaN(stopUsd) || stopUsd <= 0) {
      throw new Error(
        "KV2_EVAL_STOP_USD is required and must be a positive number (no default). Set e.g. KV2_EVAL_STOP_USD=1.50",
      );
    }
    assertSafeDatabase(options.databaseUrl || process.env.DATABASE_URL);
  }

  guardOutputDir(outDir, options.force);
  ensureDir(outDir);
  writeFileSync(path.join(outDir, RUN_MARKER_FILE), new Date().toISOString());
  const rawDir = path.join(outDir, "raw");
  ensureDir(rawDir);
  const spendFile = path.join(outDir, "spend.jsonl");

  // 1. Discover sessions
  const sessions = discoverTranscriptSessions(transcriptsDir);
  const sessionSlugs = sessions.map((s) => s.slug);

  // 2. Load questions
  if (!existsSync(questionsPath)) {
    throw new Error(`Questions file not found: ${questionsPath}`);
  }
  const questions: EvalQuestion[] = JSON.parse(readFileSync(questionsPath, "utf-8"));

  // 3. Dry-run Mode
  if (dryRun) {
    const totalChunks = sessions.reduce((sum, s) => sum + s.chunks.length, 0);
    const totalChars = sessions.reduce(
      (sum, s) => sum + s.chunks.reduce((csum, c) => csum + c.text.length, 0),
      0,
    );
    const estTranscriptTokens = Math.ceil(totalChars / 2.5);

    const estNotesTokens = estTranscriptTokens * 2 + sessions.length * 4000;
    const estNotesUsd = Math.round(estNotesTokens * 0.35e-6 * 1000) / 1000;
    const estCoreUsd = Math.round(sessions.length * 0.01 * 1000) / 1000;
    const estEmbedUsd = Math.round((totalChars / 3) * 0.02e-6 * 1000) / 1000;
    const estQaUsd = Math.round(questions.length * 0.003 * 1000) / 1000;
    const estJudgeUsd = Math.round(questions.length * 0.005 * 1000) / 1000;
    const estTotalUsd = Math.round((estNotesUsd + estCoreUsd + estEmbedUsd + estQaUsd + estJudgeUsd) * 1000) / 1000;

    const scores: EvalScores = {
      timestamp: new Date().toISOString(),
      sessions: sessionSlugs,
      dryRun: true,
      spend: {
        total_usd: 0,
        by_stage: {
          notes_est: estNotesUsd,
          core_est: estCoreUsd,
          indexing_est: estEmbedUsd,
          qa_est: estQaUsd,
          judge_est: estJudgeUsd,
        },
      },
      tokens: {
        questions_count: questions.length,
        avg_prompt_tokens: 0,
        avg_completion_tokens: 0,
        avg_total_tokens: 0,
        avg_cost_usd: 0,
      },
    };

    const reportMarkdown = `# Knowledge Layer v2 Evaluation (DRY RUN)

- Date: ${scores.timestamp}
- Sessions: ${sessions.length} (${sessionSlugs.join(", ")})
- Total Chunks: ${totalChunks}
- Total Transcript Characters: ${totalChars.toLocaleString()}
- Total Estimated Transcript Tokens: ~${estTranscriptTokens.toLocaleString()}
- Questions: ${questions.length}

## Estimated Spend Breakdown

| Stage | Estimated USD |
|---|---|
| Session Notes (K2) | ~$${estNotesUsd.toFixed(3)} |
| Campaign Core Merge (K3) | ~$${estCoreUsd.toFixed(3)} |
| Retrieval Indexing (K4) | ~$${estEmbedUsd.toFixed(3)} |
| Q&A Answers (K4) | ~$${estQaUsd.toFixed(3)} |
| Judge v3 Evaluation | ~$${estJudgeUsd.toFixed(3)} |
| **Total Estimated Spend** | **~$${estTotalUsd.toFixed(3)}** |
`;

    writeFileSync(path.join(outDir, "scores.json"), JSON.stringify(scores, null, 2));
    writeFileSync(path.join(outDir, "REPORT.md"), reportMarkdown);

    return {
      scores,
      reportMarkdown,
      totalSpentUsd: 0,
    };
  }

  // 4. Setup Database Pool & Schema
  let pool = options.pool;
  let ownPool = false;

  if (!pool) {
    const dbUrl = options.databaseUrl || process.env.DATABASE_URL;
    if (!dbUrl) {
      throw new Error("No DATABASE_URL or database pool provided for knowledge evaluation harness.");
    }
    pool = new Pool({ connectionString: dbUrl });
    ownPool = true;
  }

  try {
    await runMigrations(pool, config.migrationsDir);

    // 5. Providers with Disk Caching & Budget Guard
    const baseLlm =
      options.llm ??
      (config.llmProvider === "groq"
        ? new GroqProvider(config.groqApiKey, () => notesModel)
        : new OpenRouterProvider(config.openrouterApiKey, () => notesModel));

    const cachingLlm = new CachingLlmProvider(baseLlm, rawDir, spendFile, stopUsd);

    const baseEmbedder = options.embedder ?? new OpenRouterEmbeddingProvider();
    const cachingEmbedder = new CachingEmbeddingProvider(baseEmbedder, rawDir, spendFile, stopUsd);

    // 6. Setup Campaign & Account (persisted for resumability)
    const metaPath = path.join(outDir, "campaign-meta.json");
    let accountId: number;
    let campaignId: string;

    const existingMeta = existsSync(metaPath)
      ? (JSON.parse(readFileSync(metaPath, "utf-8")) as { accountId?: number; campaignId?: string })
      : null;

    if (existingMeta?.accountId && existingMeta?.campaignId) {
      const campCheck = await pool.query<{ id: string }>("SELECT id FROM campaigns WHERE id = $1", [
        existingMeta.campaignId,
      ]);
      if (campCheck.rows[0]) {
        accountId = existingMeta.accountId;
        campaignId = existingMeta.campaignId;
      } else {
        const accountRes = await pool.query<{ id: string }>(
          "INSERT INTO accounts (email) VALUES ($1) RETURNING id",
          [`eval-${randomUUID()}@scenekiln.internal`],
        );
        accountId = Number(accountRes.rows[0].id);

        const ledger = new BillingLedger(pool);
        await ledger.grantPromo({
          accountId,
          amountMicrosUsd: 50_000_000,
          reason: "eval harness balance",
          issuedByAccountId: accountId,
          idempotencyKey: randomUUID(),
        });

        const campaignsDir = path.join(outDir, "campaigns");
        ensureDir(campaignsDir);
        const campaignMgr = new CampaignManager(pool, campaignsDir);
        const campaign = await campaignMgr.createCampaign("Evaluation Campaign", undefined, String(accountId));
        campaignId = campaign.id;
        writeFileSync(metaPath, JSON.stringify({ accountId, campaignId }, null, 2));
      }
    } else {
      const accountRes = await pool.query<{ id: string }>(
        "INSERT INTO accounts (email) VALUES ($1) RETURNING id",
        [`eval-${randomUUID()}@scenekiln.internal`],
      );
      accountId = Number(accountRes.rows[0].id);

      const ledger = new BillingLedger(pool);
      await ledger.grantPromo({
        accountId,
        amountMicrosUsd: 50_000_000,
        reason: "eval harness balance",
        issuedByAccountId: accountId,
        idempotencyKey: randomUUID(),
      });

      const campaignsDir = path.join(outDir, "campaigns");
      ensureDir(campaignsDir);
      const campaignMgr = new CampaignManager(pool, campaignsDir);
      const campaign = await campaignMgr.createCampaign("Evaluation Campaign", undefined, String(accountId));
      campaignId = campaign.id;
      writeFileSync(metaPath, JSON.stringify({ accountId, campaignId }, null, 2));
    }

    const edition = createEdition("hosted", new BillingLedger(pool));
    const campaignsDir = path.join(outDir, "campaigns");
    ensureDir(campaignsDir);

    // 7. Process Sessions: Notes (K2) -> Core (K3) -> Index (K4)
    const sessionMap = new Map<string, number>();
    const allNotes: SessionNotesData[] = [];
    const droppedQuotesDetails: Array<{ session: string; where: string; text: string }> = [];
    let quotesTotal = 0;
    let quotesDropped = 0;

    const notesOutDir = path.join(outDir, "notes");
    ensureDir(notesOutDir);

    for (const s of sessions) {
      let dbSessionId: number;
      const existingSess = await pool.query<{ id: number }>(
        "SELECT id FROM game_sessions WHERE campaign_id = $1 AND slug = $2",
        [campaignId, s.slug],
      );

      if (existingSess.rows[0]) {
        dbSessionId = Number(existingSess.rows[0].id);
      } else {
        const sessRes = await pool.query<{ id: number }>(
          `INSERT INTO game_sessions (campaign_id, slug, name, chunk_duration_seconds, lifecycle)
           VALUES ($1, $2, $3, 300, 'ENDED')
           RETURNING id`,
          [campaignId, s.slug, `Session ${s.slug}`],
        );
        dbSessionId = Number(sessRes.rows[0].id);

        for (const c of s.chunks) {
          const chunkRelPath = `${campaignId}/sessions/${s.slug}/transcripts/chunk-${String(c.index + 1).padStart(3, "0")}.txt`;
          const fullPath = path.join(campaignsDir, chunkRelPath);
          ensureDir(path.dirname(fullPath));
          writeFileSync(fullPath, c.text, "utf-8");

          await pool.query(
            `INSERT INTO chunks (session_id, index, status, transcript_key)
             VALUES ($1, $2, 'DONE', $3)`,
            [dbSessionId, c.index, chunkRelPath],
          );
        }
      }
      sessionMap.set(s.slug, dbSessionId);

      const notesFile = path.join(notesOutDir, `${s.slug}.json`);
      let notesCached = false;
      if (existsSync(notesFile)) {
        try {
          const savedNotes = JSON.parse(readFileSync(notesFile, "utf-8")) as {
            data: SessionNotesData;
            metrics: { quotesTotal: number; quotesDropped: number; removedChars?: number; model?: string; fallbackUsed?: boolean };
          };
          allNotes.push(savedNotes.data);
          quotesTotal += savedNotes.metrics.quotesTotal;
          quotesDropped += savedNotes.metrics.quotesDropped;
          for (const ent of savedNotes.data.entities) {
            if (ent.unsupported) {
              droppedQuotesDetails.push({ session: s.slug, where: `entity ${ent.name}`, text: "(unsupported)" });
            }
          }
          // The notes cache file only holds the parsed K2 output, not a DB
          // row: a session_notes/note_records cache hit here (e.g. after
          // copying outDir artifacts into a fresh DB restore) previously
          // left the new DB with zero note_records for this session, which
          // made K3 merge into core a silent no-op and K4 index nothing —
          // every Q&A answer then came back "not in the record". Persist
          // the cached notes into THIS DB before K3/K4 run; saveSessionNotes
          // upserts on session_id so this is a no-op when already present.
          await saveSessionNotes(pool, campaignId, dbSessionId, {
            data: savedNotes.data,
            rawJson: { call1: null, call2: null },
            metrics: {
              quotesTotal: savedNotes.metrics.quotesTotal,
              quotesDropped: savedNotes.metrics.quotesDropped,
              removedChars: savedNotes.metrics.removedChars ?? 0,
              model: savedNotes.metrics.model ?? notesModel,
              fallbackUsed: savedNotes.metrics.fallbackUsed ?? false,
            },
            model: savedNotes.metrics.model ?? notesModel,
            costUsd: 0,
          });
          notesCached = true;
        } catch {
          // fall through to rebuild
        }
      }

      // Step K2: Build Notes (skipped when loaded from cache above)
      if (!notesCached) {
        const notesResult = await buildSessionNotes(
          pool,
          campaignsDir,
          cachingLlm,
          campaignId,
          s.slug,
          { force: false },
          edition.spendGate,
        );

        if (notesResult.result) {
          allNotes.push(notesResult.result.data);
          quotesTotal += notesResult.result.metrics.quotesTotal;
          quotesDropped += notesResult.result.metrics.quotesDropped;
          for (const ent of notesResult.result.data.entities) {
            if (ent.unsupported) {
              droppedQuotesDetails.push({ session: s.slug, where: `entity ${ent.name}`, text: "(unsupported)" });
            }
          }
          writeFileSync(
            notesFile,
            JSON.stringify(
              {
                data: notesResult.result.data,
                metrics: notesResult.result.metrics,
              },
              null,
              2,
            ),
          );
        }
      }

      // K3/K4 have their own completion marker, independent of the notes
      // cache above: mergeSessionIntoCore's mention_count bump is not safe
      // to replay, so a resumed run must not re-run it for a session that
      // already completed K3/K4 in an earlier (possibly interrupted) pass.
      // The marker records which (campaignId, dbSessionId) it was produced
      // for: copying cached outDir artifacts into a fresh DB restore gives
      // the session a new dbSessionId/campaignId, and a marker left over
      // from the old pair must NOT be trusted for the new one — it was
      // silently skipping K3/K4 against an empty freshly-created campaign,
      // leaving retrieval with nothing indexed (all Q&A answers "no data").
      const coreIndexMarkerFile = path.join(notesOutDir, `${s.slug}.core-index-done`);
      const coreIndexMarkerKey = `${campaignId}:${dbSessionId}`;
      const markerMatches =
        existsSync(coreIndexMarkerFile) &&
        readFileSync(coreIndexMarkerFile, "utf-8").includes(coreIndexMarkerKey);
      if (!markerMatches) {
        // Step K3: Merge into Core
        await mergeSessionIntoCore({
          pool,
          llm: cachingLlm,
          campaignId,
          sessionId: dbSessionId,
          spendGate: edition.spendGate,
          model: notesModel,
        });

        // Step K4: Index Session Chunks
        await indexSessionKnowledge(pool, campaignsDir, campaignId, dbSessionId, {
          spendGate: edition.spendGate,
          embedder: cachingEmbedder,
          forceEmbeddings: true,
        });

        writeFileSync(coreIndexMarkerFile, `${new Date().toISOString()} ${coreIndexMarkerKey}`);
      }
    }

    // 8. Q&A for all questions (resumable per-question)
    const answers: Array<{
      id: string;
      session: string;
      question: string;
      answer: string;
      citations: unknown[];
      confidence: string;
      costUsd?: number | null;
      promptTokens?: number;
      completionTokens?: number;
    }> = [];

    let totalQaCost = 0;
    const totalPromptTokens = 0;
    const totalCompletionTokens = 0;

    for (const q of questions) {
      const qaCacheFile = path.join(rawDir, `qa-${q.id}.json`);
      if (existsSync(qaCacheFile)) {
        try {
          const cachedAns = JSON.parse(readFileSync(qaCacheFile, "utf-8"));
          answers.push(cachedAns);
          totalQaCost += cachedAns.costUsd ?? 0;
          continue;
        } catch {
          // fall through
        }
      }

      const targetSessionId = q.session === "multi" ? undefined : sessionMap.get(q.session);
      const qaOpts: AskKnowledgeOptions = {
        sessionId: targetSessionId,
        embedder: cachingEmbedder,
        spendGate: edition.spendGate,
        model: answerModel,
      };

      const qaRes = await askKnowledge(pool, cachingLlm, campaignId, q.question, qaOpts);

      const cost = qaRes.costUsd ?? 0;
      totalQaCost += cost;

      const ansObj = {
        id: q.id,
        session: q.session,
        question: q.question,
        answer: qaRes.answer,
        citations: qaRes.citations,
        confidence: qaRes.confidence,
        costUsd: cost,
      };
      writeFileSync(qaCacheFile, JSON.stringify(ansObj, null, 2));
      answers.push(ansObj);
    }

    writeFileSync(path.join(outDir, "qa-answers.json"), JSON.stringify(answers, null, 2));

    // 9. Judge step using Judge v3 rules (resumable per batch)
    const judgeItems = questions.map((q) => {
      const matchingAnswer = answers.find((a) => a.id === q.id);
      return {
        id: q.id,
        question: q.question,
        reference_answer: q.reference_answer,
        must_include: q.must_include,
        answerable: q.answerable,
        system_answer: matchingAnswer?.answer ?? "(no answer)",
      };
    });

    const batchSize = 25;
    const verdicts: Array<{ id: string; verdict: "correct" | "partial" | "incorrect" | "no_data" | "hallucination"; reasoning: string }> = [];

    for (let i = 0; i < judgeItems.length; i += batchSize) {
      const batchIdx = Math.floor(i / batchSize);
      const judgeCacheFile = path.join(rawDir, `judge-batch-${batchIdx}.json`);
      if (existsSync(judgeCacheFile)) {
        try {
          const cachedBatch = JSON.parse(readFileSync(judgeCacheFile, "utf-8")) as typeof verdicts;
          verdicts.push(...cachedBatch);
          continue;
        } catch {
          // fall through
        }
      }

      const chunk = judgeItems.slice(i, i + batchSize);
      const judgePrompt = JSON.stringify(chunk, null, 1);
      const judgeCompletion = await cachingLlm.complete({
        model: judgeModel,
        system: JUDGE_V3,
        user: judgePrompt,
        jsonSchema: {
          name: "qa_verdicts",
          schema: JUDGE_SCHEMA,
        },
      });

      let parsedVerdicts: Array<{ id: string; verdict: "correct" | "partial" | "incorrect" | "no_data" | "hallucination"; reasoning: string }> = [];
      try {
        const parsed = JSON.parse(judgeCompletion) as {
          verdicts?: Array<{ id: string; verdict: "correct" | "partial" | "incorrect" | "no_data" | "hallucination"; reasoning: string }>;
        };
        parsedVerdicts = parsed.verdicts ?? [];
      } catch {
        parsedVerdicts = chunk.map((c) => ({
          id: c.id,
          verdict: "no_data" as const,
          reasoning: "Unparseable judge output",
        }));
      }

      const batchVerdicts: typeof verdicts = [];
      for (const c of chunk) {
        const found = parsedVerdicts.find((v) => v.id === c.id);
        batchVerdicts.push(
          found ?? {
            id: c.id,
            verdict: "incorrect",
            reasoning: "Missing verdict from judge",
          },
        );
      }
      writeFileSync(judgeCacheFile, JSON.stringify(batchVerdicts, null, 2));
      verdicts.push(...batchVerdicts);
    }

    writeFileSync(path.join(outDir, "qa-verdicts.json"), JSON.stringify(verdicts, null, 2));

    // 10. Compute QA Scores Grouped by Session & Overall
    const verdictMap = new Map(verdicts.map((v) => [v.id, v]));

    const scoreGroup = (subset: EvalQuestion[]): QaScoreGroup => {
      const total = subset.length;
      let correct = 0;
      let partial = 0;
      let incorrect = 0;
      let no_data = 0;
      let hallucination = 0;

      for (const q of subset) {
        const v = verdictMap.get(q.id)?.verdict ?? "incorrect";
        if (v === "correct") correct++;
        else if (v === "partial") partial++;
        else if (v === "incorrect") incorrect++;
        else if (v === "no_data") no_data++;
        else if (v === "hallucination") hallucination++;
      }

      return {
        total,
        correct,
        partial,
        incorrect,
        no_data,
        hallucination,
        correct_pct: total > 0 ? Math.round((correct / total) * 1000) / 10 : 0,
        hallucination_pct: total > 0 ? Math.round((hallucination / total) * 1000) / 10 : 0,
      };
    };

    const qaAll = scoreGroup(questions);
    const bySession: Record<string, QaScoreGroup> = {};

    const sessionKeys = Array.from(new Set(questions.map((q) => q.session)));
    for (const sk of sessionKeys) {
      bySession[sk] = scoreGroup(questions.filter((q) => q.session === sk));
    }

    // Hallucinations list
    const hallucinations = questions
      .filter((q) => verdictMap.get(q.id)?.verdict === "hallucination")
      .map((q) => {
        const ans = answers.find((a) => a.id === q.id);
        const v = verdictMap.get(q.id);
        return {
          id: q.id,
          session: q.session,
          question: q.question,
          answer: ans?.answer ?? "",
          reference: q.reference_answer,
          reasoning: v?.reasoning ?? "",
        };
      });

    // 11. Golden Set Recall (optional)
    let goldenMetrics: EvalScores["golden"] = undefined;
    if (goldPath && existsSync(goldPath)) {
      const goldSet = JSON.parse(readFileSync(goldPath, "utf-8")) as GoldenSet;
      const cands = notesToCandidates(allNotes);
      const evalRes = evaluateFacts(
        {
          nodes: cands.nodes as never,
          edges: cands.edges.map((e) => ({ ...e, id: `${e.fromId}-${e.type}-${e.toId}` })) as never,
        },
        goldSet,
      );

      goldenMetrics = {
        nodes_found: evalRes.nodeRecall.found,
        nodes_total: evalRes.nodeRecall.total,
        nodes_pct: evalRes.nodeRecall.total > 0 ? Math.round((evalRes.nodeRecall.found / evalRes.nodeRecall.total) * 1000) / 10 : 0,
        core_edges_found: evalRes.core.found,
        core_edges_total: evalRes.core.total,
        core_edges_pct: evalRes.core.total > 0 ? Math.round((evalRes.core.found / evalRes.core.total) * 1000) / 10 : 0,
        nice_edges_found: evalRes.nice.found,
        nice_edges_total: evalRes.nice.total,
      };
    }

    // 12. Spend breakdown from spend.jsonl
    const totalSpent = getSpentTotal(spendFile);
    const spendEntries = existsSync(spendFile)
      ? readFileSync(spendFile, "utf-8")
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l) as { stage: string; cost: number })
      : [];

    const spendByStage: Record<string, number> = {};
    for (const se of spendEntries) {
      spendByStage[se.stage] = Math.round(((spendByStage[se.stage] ?? 0) + (se.cost ?? 0)) * 10000) / 10000;
    }

    // 13. Aggregate scores
    const scores: EvalScores = {
      timestamp: new Date().toISOString(),
      sessions: sessionSlugs,
      qa: {
        all: qaAll,
        by_session: bySession,
      },
      hallucinations,
      quotes: {
        total: quotesTotal,
        verified: quotesTotal - quotesDropped,
        dropped: quotesDropped,
        dropped_pct: quotesTotal > 0 ? Math.round((quotesDropped / quotesTotal) * 1000) / 10 : 0,
        dropped_details: droppedQuotesDetails,
      },
      tokens: {
        questions_count: questions.length,
        avg_prompt_tokens: questions.length > 0 ? Math.round(totalPromptTokens / questions.length) : 0,
        avg_completion_tokens: questions.length > 0 ? Math.round(totalCompletionTokens / questions.length) : 0,
        avg_total_tokens: questions.length > 0 ? Math.round((totalPromptTokens + totalCompletionTokens) / questions.length) : 0,
        avg_cost_usd: questions.length > 0 ? Math.round((totalQaCost / questions.length) * 10000) / 10000 : 0,
      },
      spend: {
        total_usd: totalSpent,
        by_stage: spendByStage,
      },
      golden: goldenMetrics,
    };

    // 14. Render Markdown Report
    const sessionRows = Object.entries(bySession)
      .map(
        ([sk, g]) =>
          `| ${sk} | ${g.total} | ${g.correct} | ${g.partial} | ${g.incorrect} | ${g.no_data} | ${g.hallucination} | ${g.correct_pct}% | ${g.hallucination_pct}% |`,
      )
      .join("\n");

    const halluRows =
      hallucinations.length > 0
        ? hallucinations
            .map(
              (h) =>
                `### ${h.id} (${h.session})\n**Q**: ${h.question}\n**A**: ${h.answer}\n**Reference**: ${h.reference}\n**Judge reasoning**: ${h.reasoning}\n`,
            )
            .join("\n")
        : "_No made-up answers / hallucinations detected._\n";

    const goldenSection = goldenMetrics
      ? `## Golden Set Recall (E1 Comparison)

- **Node Recall**: ${goldenMetrics.nodes_found} / ${goldenMetrics.nodes_total} (${goldenMetrics.nodes_pct}%)
- **Core Relation Recall**: ${goldenMetrics.core_edges_found} / ${goldenMetrics.core_edges_total} (${goldenMetrics.core_edges_pct}%)
- **Nice Relation Recall**: ${goldenMetrics.nice_edges_found} / ${goldenMetrics.nice_edges_total}
`
      : "";

    const reportMarkdown = `# Knowledge Layer v2 Evaluation Report

- **Date**: ${scores.timestamp}
- **Sessions Evaluated**: ${sessionSlugs.join(", ")}
- **Judge Model**: \`${judgeModel}\` (Judge v3 rules)
- **Answer Model**: \`${answerModel}\`
- **Notes Model**: \`${notesModel}\`
- **Total Spend**: **$${totalSpent.toFixed(4)}**

## Q&A Results by Session & Overall

| Session | Total | Correct | Partial | Incorrect | No Data | Hallucinations | Correct % | Hallu % |
|---|---|---|---|---|---|---|---|---|
| **All** | **${qaAll.total}** | **${qaAll.correct}** | **${qaAll.partial}** | **${qaAll.incorrect}** | **${qaAll.no_data}** | **${qaAll.hallucination}** | **${qaAll.correct_pct}%** | **${qaAll.hallucination_pct}%** |
${sessionRows}

## Hallucinations & Made-up Answers (${hallucinations.length})

${halluRows}

## Quote Verification & Dropped Quotes

- **Total Quotes Generated**: ${quotesTotal}
- **Verified Quotes**: ${quotesTotal - quotesDropped}
- **Dropped Quotes**: ${quotesDropped} (${scores.quotes?.dropped_pct}%)
${
  droppedQuotesDetails.length > 0
    ? `\nDropped details:\n${droppedQuotesDetails.map((d) => `- [${d.session}] ${d.where}: ${d.text}`).join("\n")}\n`
    : ""
}

## Cost & Token Breakdown

- **Total Spend**: $${totalSpent.toFixed(4)}
${Object.entries(spendByStage)
  .map(([st, c]) => `  - **${st}**: $${c.toFixed(4)}`)
  .join("\n")}
- **Avg Cost per Question**: $${scores.tokens?.avg_cost_usd.toFixed(4)}

${goldenSection}
`;

    writeFileSync(path.join(outDir, "scores.json"), JSON.stringify(scores, null, 2));
    writeFileSync(path.join(outDir, "REPORT.md"), reportMarkdown);

    return {
      scores,
      reportMarkdown,
      totalSpentUsd: totalSpent,
    };
  } finally {
    if (ownPool) {
      await pool.end();
    }
  }
}
