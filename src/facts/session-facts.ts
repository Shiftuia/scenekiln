import { readFile } from "node:fs/promises";
import type pg from "pg";
import type { LLMProvider } from "../llm/provider.js";
import type { SceneAnalysis, ChunkRecord } from "../types.js";
import { extractAndReduce, type ChunkFactInput, type ExtractionCallRecorder, type ExtractionCostRecorder } from "./extraction.js";
import type { CampaignGraphManager } from "./graph-manager.js";
import { recordGenerationCost } from "../costs/cost-recorder.js";
import { config } from "../config.js";
import type { SpendGate } from "../identity/edition.js";
import { InsufficientBalanceError } from "../billing/ledger.js";
import { openPaidOperation, BALANCE_SKIP_STATUS, type PaidOperation } from "../billing/paid-operation.js";

interface DoneChunkRow {
  index: number;
  status: ChunkRecord["status"];
  skip_reason: string | null;
  analysis: SceneAnalysis | null;
  transcript_key: string | null;
  off_topic: boolean | null;
}

/**
 * Every DONE, non-off-topic, non-skipped chunk of a session as map-step
 * input, ignoring the `fact_extraction_last_chunk_index` watermark — used
 * by `npm run facts:rebuild --fresh-map` to re-extract a whole session from
 * scratch, unlike extractSessionFacts's incremental "only chunks past the
 * watermark" pass below.
 */
export async function loadAllChunkFactInputs(pool: pg.Pool, campaignsDir: string, dbSessionId: number): Promise<ChunkFactInput[]> {
  const chunksRes = await pool.query<DoneChunkRow>(
    `SELECT index, status, skip_reason, analysis, transcript_key, off_topic FROM chunks WHERE session_id = $1 ORDER BY index ASC`,
    [dbSessionId],
  );
  const doneChunks = chunksRes.rows.filter((c) => c.status === "DONE" && !c.skip_reason && !c.off_topic);
  const inputs: ChunkFactInput[] = [];
  for (const chunk of doneChunks) {
    const chunkId = `chunk-${String(chunk.index + 1).padStart(3, "0")}`;
    const input = chunkFactInput({ analysis: chunk.analysis ?? undefined });
    if (input) {
      inputs.push({ ...input, chunkId });
      continue;
    }
    const transcript = chunk.transcript_key
      ? await readFile(`${campaignsDir}/${chunk.transcript_key}`, "utf-8").catch(() => undefined)
      : undefined;
    if (transcript?.trim()) inputs.push({ chunkId, summary: transcript, location: "", sceneDescription: "", characterActions: [] });
  }
  return inputs;
}

/** Builds one chunk's map-step input from its already-computed SceneAnalysis, falling back to the raw transcript only when analysis is missing (see RFC section 1). */
function chunkFactInput(chunk: { analysis?: SceneAnalysis }): ChunkFactInput | undefined {
  if (chunk.analysis) {
    return {
      chunkId: "",
      summary: chunk.analysis.summary,
      location: chunk.analysis.current_scene.location,
      sceneDescription: chunk.analysis.current_scene.description,
      characterActions: chunk.analysis.character_actions ?? [],
      story: chunk.analysis.story,
    };
  }
  return undefined;
}

/**
 * Runs the extraction map-reduce for one finished session and merges the
 * result into the campaign's fact graph, updating the session's
 * `factExtractionStatus` lifecycle field in Postgres as it goes (mirrors the
 * `visualStatus` lifecycle convention on CampaignCharacter). Reads/writes
 * the game_sessions row directly rather than through the live SessionManager,
 * since by the time this fire-and-forget job runs the session may no longer
 * be the active one (a new session can start immediately after stop).
 *
 * Only chunks past `fact_extraction_last_chunk_index` (the watermark left by
 * the previous successful run, if any) are fed into map/reduce — a
 * Continue -> Stop cycle on the same session must not re-extract chunks
 * already merged into the graph, which would duplicate every fact/edge
 * (fact-extraction-analysis.md §4 / campaign-language-facts.md §4). The
 * watermark only advances past chunks whose facts were actually attempted
 * this run (on a no-op run with nothing new, it stays put).
 */
export async function extractSessionFacts(
  pool: pg.Pool,
  campaignsDir: string,
  llm: LLMProvider,
  graphManager: CampaignGraphManager,
  campaignId: string,
  sessionId: string,
  models?: { extractor?: string; reducer?: string },
  roster: string[] = [],
  language = "en",
  spendGate?: SpendGate,
): Promise<void> {
  const setStatus = async (status: "pending" | "running" | "done" | "failed" | typeof BALANCE_SKIP_STATUS, error?: string) => {
    await pool.query(
      `UPDATE game_sessions SET fact_extraction_status = $3, fact_extraction_error = $4, updated_at = now() WHERE campaign_id = $1 AND slug = $2`,
      [campaignId, sessionId, status, error ?? null],
    );
  };

  try {
    await setStatus("running");
    const sessionRes = await pool.query<{ id: number; fact_extraction_last_chunk_index: number | null }>(
      `SELECT id, fact_extraction_last_chunk_index FROM game_sessions WHERE campaign_id = $1 AND slug = $2 AND deleted_at IS NULL`,
      [campaignId, sessionId],
    );
    const dbSessionId = sessionRes.rows[0]?.id;
    if (dbSessionId === undefined) {
      // Session was soft-deleted (or never existed) before this fire-and-forget
      // job ran — nothing to extract into a trashed session's graph.
      return;
    }
    const lastChunkIndex = sessionRes.rows[0].fact_extraction_last_chunk_index;

    const chunksRes = await pool.query<DoneChunkRow>(
      `SELECT index, status, skip_reason, analysis, transcript_key, off_topic FROM chunks WHERE session_id = $1 ORDER BY index ASC`,
      [dbSessionId],
    );
    // Card 4 step 5: off_topic chunks (analyst judged in_game=false) are
    // marked, never deleted, but must never feed fact extraction — pure
    // table talk has nothing to extract and would only pollute the graph.
    const doneChunks = chunksRes.rows.filter((c) => c.status === "DONE" && !c.skip_reason && !c.off_topic && (lastChunkIndex === null || c.index > lastChunkIndex));
    const inputs: ChunkFactInput[] = [];
    let highestIndexSeen = lastChunkIndex;
    for (const chunk of doneChunks) {
      highestIndexSeen = highestIndexSeen === null ? chunk.index : Math.max(highestIndexSeen, chunk.index);
      const chunkId = `chunk-${String(chunk.index + 1).padStart(3, "0")}`;
      const input = chunkFactInput({ analysis: chunk.analysis ?? undefined });
      if (input) {
        inputs.push({ ...input, chunkId });
        continue;
      }
      // FAILED-analysis fallback: re-hydrate the raw transcript from disk
      // via its object-store key (transcript text is never stored in Postgres).
      const transcript = chunk.transcript_key
        ? await readFile(`${campaignsDir}/${chunk.transcript_key}`, "utf-8").catch(() => undefined)
        : undefined;
      if (transcript?.trim()) {
        inputs.push({ chunkId, summary: transcript, location: "", sceneDescription: "", characterActions: [] });
      }
    }

    if (inputs.length > 0) {
      let paid: PaidOperation;
      try {
        paid = await openPaidOperation(spendGate, pool, campaignId, "fact_extraction", config.extractionReservePerChunkUsd * (inputs.length + 1));
      } catch (err) {
        if (!(err instanceof InsufficientBalanceError)) throw err;
        // Watermark stays put, so the next Stop (or facts:rebuild) after a top-up re-extracts these chunks.
        await setStatus(BALANCE_SKIP_STATUS, err.message);
        return;
      }
      const recordCall: ExtractionCallRecorder = async (step, rawResponse, chunkId, promptVersion) => {
        await pool.query(
          `INSERT INTO fact_extraction_calls (campaign_id, session_id, step, chunk_id, raw_response, prompt_version) VALUES ($1, $2, $3, $4, $5, $6)`,
          [campaignId, sessionId, step, chunkId ?? null, rawResponse, promptVersion ?? null],
        );
      };
      const recordCost: ExtractionCostRecorder = async (step, info) => {
        // Awaited (not fire-and-forget): extractAndReduce awaits this before
        // its own promise resolves, so a caller like facts-rebuild.ts that
        // pool.end()s right after does not race the insert.
        await recordGenerationCost(pool, {
          campaignId,
          sessionId: dbSessionId,
          callType: step === "map" ? "fact_extraction" : "fact_reduction",
          model: info.model,
          costUsd: info.costUsd,
          succeeded: true,
        });
      };
      await paid.run(() => extractAndReduce(llm, graphManager, campaignId, sessionId, inputs, models, roster, language, recordCall, recordCost));
    }
    // Advance the watermark past every DONE chunk considered this run (not
    // just the ones that yielded an input) — a chunk with no analysis and no
    // recoverable transcript will never produce a fact on a later retry
    // either, so leaving the watermark behind it would just re-skip it
    // forever instead of re-extracting it.
    if (highestIndexSeen !== lastChunkIndex) {
      await pool.query(`UPDATE game_sessions SET fact_extraction_last_chunk_index = $3 WHERE campaign_id = $1 AND slug = $2`, [campaignId, sessionId, highestIndexSeen]);
    }
    await setStatus("done");
  } catch (err) {
    await setStatus("failed", (err as Error).message).catch(() => undefined);
  }
}
