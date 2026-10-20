import type pg from "pg";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { LLMProvider } from "../../llm/provider.js";
import type { SpendGate } from "../../identity/edition.js";
import { config } from "../../config.js";
import { openPaidOperation, BALANCE_SKIP_STATUS, type PaidOperation } from "../../billing/paid-operation.js";
import { InsufficientBalanceError } from "../../billing/ledger.js";
import { recordGenerationCost } from "../../costs/cost-recorder.js";
import { dedupeOverlap, parseRawLines, type ChunkTranscript, type Line } from "./overlap.js";
import {
  extractSessionNotes,
  type ExtractNotesInput,
  type ExtractionModels,
  type ExtractNotesResult,
} from "./generator.js";
import { getSessionNotes, setSessionNotesStatus, saveSessionNotes } from "./storage.js";
import type { EntityItem, ThreadItem, RelationItem } from "./schema.js";
import { knowledgeNotesShouldRun } from "../../settings/knowledge-gates.js";
import { mergeSessionIntoCore } from "../core/merge.js";
import { indexSessionKnowledge } from "../indexing.js";

interface ChunkDbRow {
  id: number;
  index: number;
  status: string;
  skip_reason: string | null;
  off_topic: boolean | null;
  transcript_key: string | null;
}

export interface BuildNotesOptions {
  force?: boolean;
  dryRun?: boolean;
  skipMerge?: boolean;
}

export interface BuildNotesResult {
  status: "done" | "skipped_idempotent" | "skipped_insufficient_balance" | "dry_run";
  notesId?: string;
  result?: ExtractNotesResult;
  estimatedTokens?: number;
  estimatedCostUsd?: number;
}

/**
 * Loads and de-overlaps all chunks for a session from the DB and storage.
 */
export async function loadDeoverlappedChunks(
  pool: pg.Pool,
  campaignsDir: string,
  dbSessionId: number,
): Promise<{ chunks: ChunkTranscript[]; totalChars: number; removedChars: number }> {
  const chunksRes = await pool.query<ChunkDbRow>(
    `SELECT id, index, status, skip_reason, off_topic, transcript_key
     FROM chunks
     WHERE session_id = $1
     ORDER BY index ASC`,
    [dbSessionId],
  );

  const doneChunks = chunksRes.rows.filter(
    (c) => c.status === "DONE" && !c.skip_reason && !c.off_topic && c.transcript_key,
  );

  const chunks: ChunkTranscript[] = [];
  let prevLines: Line[] = [];
  let totalChars = 0;
  let totalRemovedChars = 0;

  for (const chunk of doneChunks) {
    const filePath = path.join(campaignsDir, chunk.transcript_key!);
    const rawText = await readFile(filePath, "utf-8").catch(() => "");
    const lines = parseRawLines(rawText);
    const chunkChars = lines.reduce((a, l) => a + l.text.length, 0);
    totalChars += chunkChars;

    const { kept, removed } = prevLines.length ? dedupeOverlap(prevLines, lines) : { kept: lines, removed: 0 };
    totalRemovedChars += removed;
    chunks.push({
      index: chunk.index,
      lines: kept,
      removedChars: removed,
    });
    prevLines = lines;
  }

  return { chunks, totalChars, removedChars: totalRemovedChars };
}

/**
 * Loads prior session entities, threads, and relations from note_records in the database.
 */
export async function loadPriorNotesContext(
  pool: pg.Pool,
  campaignId: string,
  currentDbSessionId: number,
): Promise<{ entities: EntityItem[]; threads: ThreadItem[]; relations: RelationItem[] }> {
  const recordsRes = await pool.query<{ kind: string; body: unknown }>(
    `SELECT nr.kind, nr.body
     FROM note_records nr
     JOIN game_sessions gs ON gs.id = nr.session_id
     WHERE nr.campaign_id = $1
       AND nr.session_id != $2
       AND gs.deleted_at IS NULL
     ORDER BY gs.created_at ASC, nr.created_at ASC`,
    [campaignId, currentDbSessionId],
  );

  const entities: EntityItem[] = [];
  const threads: ThreadItem[] = [];
  const relations: RelationItem[] = [];

  for (const row of recordsRes.rows) {
    if (row.kind === "entity") entities.push(row.body as EntityItem);
    else if (row.kind === "thread") threads.push(row.body as ThreadItem);
    else if (row.kind === "relation") relations.push(row.body as RelationItem);
  }

  return { entities, threads, relations };
}

/**
 * Builds or rebuilds session notes for a campaign session.
 */
export async function buildSessionNotes(
  pool: pg.Pool,
  campaignsDir: string,
  llm: LLMProvider,
  campaignId: string,
  sessionSlugOrId: string | number,
  options: BuildNotesOptions = {},
  spendGate?: SpendGate,
): Promise<BuildNotesResult> {
  // 1. Resolve game_sessions record
  const isNumeric = typeof sessionSlugOrId === "number" || /^\d+$/.test(String(sessionSlugOrId));
  const sessionRes = await pool.query<{ id: number; slug: string }>(
    isNumeric
      ? `SELECT id, slug FROM game_sessions WHERE campaign_id = $1 AND id = $2 AND deleted_at IS NULL`
      : `SELECT id, slug FROM game_sessions WHERE campaign_id = $1 AND slug = $2 AND deleted_at IS NULL`,
    [campaignId, sessionSlugOrId],
  );

  const sessionRow = sessionRes.rows[0];
  if (!sessionRow) {
    throw new Error(`Session ${sessionSlugOrId} not found in campaign ${campaignId}`);
  }
  const dbSessionId = sessionRow.id;
  const sessionSlug = sessionRow.slug;

  // 2. Check existing notes idempotency
  const existingNotes = await getSessionNotes(pool, campaignId, dbSessionId);
  if (existingNotes?.status === "done" && !options.force) {
    return { status: "skipped_idempotent", notesId: existingNotes.id };
  }

  // 3. Load de-overlapped chunks
  const { chunks, totalChars: _totalChars, removedChars: _removedChars } = await loadDeoverlappedChunks(pool, campaignsDir, dbSessionId);
  if (chunks.length === 0) {
    return { status: "skipped_idempotent" };
  }

  // 4. Load campaign roster & prior session notes context
  const campaignRes = await pool.query<{ data: { characters?: { name: string; playerName?: string; description?: string }[] } }>(
    `SELECT data FROM campaigns WHERE id = $1`,
    [campaignId],
  );
  // Also check characters table
  const charsRes = await pool.query<{ data: { name: string; playerName?: string; description?: string } }>(
    `SELECT data FROM characters WHERE campaign_id = $1`,
    [campaignId],
  );
  const roster = [
    ...(campaignRes.rows[0]?.data?.characters ?? []),
    ...charsRes.rows.map((r) => r.data),
  ];

  const prior = await loadPriorNotesContext(pool, campaignId, dbSessionId);

  // 5. Dry run estimate
  if (options.dryRun) {
    // Approx 2.5 characters per token input for Russian, plus header and schema
    const transcriptChars = chunks.reduce((acc, c) => acc + c.lines.reduce((lacc, l) => lacc + l.text.length, 0), 0);
    const estInputTokens = Math.ceil((transcriptChars + 2000) / 2.5);
    // Two calls: call 1 input + call 2 input (which includes entity list ~1000 tokens)
    const estTotalTokens = estInputTokens * 2 + 3000;
    // gpt-6-luna estimate ~$0.1 / M input, ~$0.5 / M output -> ~$0.02 - $0.05
    const estCostUsd = Math.max(0.01, Math.round((estTotalTokens * 0.5e-6) * 1000) / 1000);
    return {
      status: "dry_run",
      estimatedTokens: estTotalTokens,
      estimatedCostUsd: estCostUsd,
    };
  }

  // 6. Paid operation & execution
  const models: ExtractionModels = {
    primary: config.knowledgeNotesModel,
    fallback: config.knowledgeNotesFallbackModel,
  };

  await setSessionNotesStatus(pool, campaignId, dbSessionId, "running");

  let paid: PaidOperation;
  try {
    paid = await openPaidOperation(spendGate, pool, campaignId, "session_notes", config.knowledgeNotesReserveUsd);
  } catch (err) {
    if (err instanceof InsufficientBalanceError) {
      await setSessionNotesStatus(pool, campaignId, dbSessionId, BALANCE_SKIP_STATUS, err.message);
      return { status: "skipped_insufficient_balance" };
    }
    await setSessionNotesStatus(pool, campaignId, dbSessionId, "failed", (err as Error).message);
    throw err;
  }

  try {
    const input: ExtractNotesInput = {
      campaignId,
      sessionId: sessionSlug,
      chunks,
      roster,
      priorEntities: prior.entities,
      priorThreads: prior.threads,
      priorRelations: prior.relations,
    };

    const result = await paid.run(async () => {
      let recordedCalls = 0;
      const extraction = await extractSessionNotes(llm, models, {
        ...input,
        onUsage: async (info) => {
          recordedCalls++;
          await recordGenerationCost(pool, {
            campaignId,
            sessionId: dbSessionId,
            callType: "session_notes",
            model: info.model,
            costUsd: info.costUsd,
            succeeded: info.succeeded,
          });
        },
      });
      if (recordedCalls === 0) {
        await recordGenerationCost(pool, {
          campaignId,
          sessionId: dbSessionId,
          callType: "session_notes",
          model: extraction.model,
          costUsd: extraction.costUsd,
          succeeded: true,
        });
      }
      return extraction;
    });

    const notesId = await saveSessionNotes(pool, campaignId, dbSessionId, result);
    return { status: "done", notesId, result };
  } catch (err) {
    await setSessionNotesStatus(pool, campaignId, dbSessionId, "failed", (err as Error).message);
    throw err;
  }
}

export interface EnqueueNotesDeps {
  getSettings: () => { knowledgeNotesEnabled?: boolean };
  pool: pg.Pool;
  campaignsDir: string;
  llm: LLMProvider;
  spendGate?: SpendGate;
  buildNotes?: typeof buildSessionNotes;
}

/**
 * Triggers Knowledge v2 layer 1 (session notes) and layer 2 (campaign core merge)
 * after a session ends. Gated by knowledgeNotesEnabled.
 */
export function enqueueNotesForEndedSession(
  deps: EnqueueNotesDeps,
  campaignId: string,
  sessionId: string | number,
  options: BuildNotesOptions = {},
): Promise<BuildNotesResult | undefined> | undefined {
  if (!knowledgeNotesShouldRun(deps.getSettings())) {
    return undefined;
  }
  const builder = deps.buildNotes ?? buildSessionNotes;
  const promise = builder(deps.pool, deps.campaignsDir, deps.llm, campaignId, sessionId, options, deps.spendGate)
    .then(async (res) => {
      if (res?.status === "done" && typeof deps.pool?.query === "function") {
        try {
          const sessionRow = await deps.pool.query<{ id: number }>(
            typeof sessionId === "number" || /^\d+$/.test(String(sessionId))
              ? "SELECT id FROM game_sessions WHERE campaign_id = $1 AND id = $2"
              : "SELECT id FROM game_sessions WHERE campaign_id = $1 AND slug = $2",
            [campaignId, sessionId],
          );
          if (sessionRow.rows[0]) {
            await mergeSessionIntoCore({
              pool: deps.pool,
              llm: deps.llm,
              campaignId,
              sessionId: sessionRow.rows[0].id,
              spendGate: deps.spendGate,
            });
            try {
              await indexSessionKnowledge(deps.pool, deps.campaignsDir, campaignId, sessionRow.rows[0].id, {
                spendGate: deps.spendGate,
              });
            } catch (err) {
              console.error(`[knowledge-retrieval] indexing failed after session ${sessionId}:`, err);
            }
          }
        } catch (err) {
          console.error(`[campaign-core] merge failed after session ${sessionId}:`, err);
        }
      }
      return res;
    });
  promise.catch((err) => console.error(`Session notes extraction failed for session ${sessionId}:`, err));
  return promise;
}
