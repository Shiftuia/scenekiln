import type pg from "pg";
import type { LLMProvider } from "../llm/provider.js";
import type { ChunkRecord, SceneAnalysis } from "../types.js";
import { extractSessionCards, type ChunkCardInput } from "./extraction.js";
import type { EntityCardManager } from "./card-manager.js";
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
  off_topic: boolean | null;
}

/**
 * Runs the cards extraction for one finished session and merges the result into the campaign's
 * entity-card roster. Mirrors facts/session-facts.ts's extractSessionFacts structurally (same
 * watermark-based incremental re-run, same off-topic exclusion) but is a fully independent read
 * path — no import from facts/*, no shared DB write — per "cards must work
 * when the graph is off, and vice versa". Uses its OWN watermark column
 * (card_extraction_last_chunk_index) so toggling one pipeline's flag never perturbs the other's
 * progress.
 */
export async function extractSessionCardsForSession(
  pool: pg.Pool,
  llm: LLMProvider,
  cardManager: EntityCardManager,
  campaignId: string,
  sessionId: string,
  model: string | undefined,
  language = "en",
  spendGate?: SpendGate,
): Promise<void> {
  const setStatus = async (status: "pending" | "running" | "done" | "failed" | typeof BALANCE_SKIP_STATUS, error?: string) => {
    await pool.query(
      `UPDATE game_sessions SET card_extraction_status = $3, card_extraction_error = $4, updated_at = now() WHERE campaign_id = $1 AND slug = $2`,
      [campaignId, sessionId, status, error ?? null],
    );
  };

  try {
    await setStatus("running");
    const sessionRes = await pool.query<{ id: number; card_extraction_last_chunk_index: number | null }>(
      `SELECT id, card_extraction_last_chunk_index FROM game_sessions WHERE campaign_id = $1 AND slug = $2 AND deleted_at IS NULL`,
      [campaignId, sessionId],
    );
    const dbSessionId = sessionRes.rows[0]?.id;
    if (dbSessionId === undefined) return; // soft-deleted/never existed — nothing to extract into

    const lastChunkIndex = sessionRes.rows[0].card_extraction_last_chunk_index;
    const chunksRes = await pool.query<DoneChunkRow>(
      `SELECT index, status, skip_reason, analysis, off_topic FROM chunks WHERE session_id = $1 ORDER BY index ASC`,
      [dbSessionId],
    );
    const doneChunks = chunksRes.rows.filter((c) => c.status === "DONE" && !c.skip_reason && !c.off_topic && (lastChunkIndex === null || c.index > lastChunkIndex));
    const inputs: ChunkCardInput[] = [];
    let highestIndexSeen = lastChunkIndex;
    for (const chunk of doneChunks) {
      highestIndexSeen = highestIndexSeen === null ? chunk.index : Math.max(highestIndexSeen, chunk.index);
      if (!chunk.analysis) continue;
      inputs.push({ chunkId: `chunk-${String(chunk.index + 1).padStart(3, "0")}`, story: chunk.analysis.story, summary: chunk.analysis.summary });
    }

    if (inputs.length > 0) {
      let paid: PaidOperation;
      try {
        paid = await openPaidOperation(spendGate, pool, campaignId, "card_extraction", config.extractionReservePerChunkUsd * (inputs.length + 1));
      } catch (err) {
        if (!(err instanceof InsufficientBalanceError)) throw err;
        // Watermark stays put, so the next Stop after a top-up re-extracts these chunks.
        await setStatus(BALANCE_SKIP_STATUS, err.message);
        return;
      }
      const existing = await cardManager.load(campaignId);
      const { cards, quotes } = await paid.run(() => extractSessionCards(llm, existing, inputs, sessionId, language, model, (info) => {
        // Returned (not fire-and-forget): extractSessionCards awaits this
        // before its own promise resolves, so a caller that pool.end()s
        // right after extractSessionCardsForSession does not race the insert.
        return recordGenerationCost(pool, { campaignId, sessionId: dbSessionId, callType: "card_extraction", model: info.model, costUsd: info.costUsd, succeeded: true }).then(() => undefined);
      }));
      if (cards.length) await cardManager.merge(campaignId, sessionId, cards, quotes);
    }

    if (highestIndexSeen !== lastChunkIndex) {
      await pool.query(`UPDATE game_sessions SET card_extraction_last_chunk_index = $3 WHERE campaign_id = $1 AND slug = $2`, [campaignId, sessionId, highestIndexSeen]);
    }
    await setStatus("done");
  } catch (err) {
    await setStatus("failed", (err as Error).message).catch(() => undefined);
  }
}
