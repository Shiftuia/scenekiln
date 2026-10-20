import type pg from "pg";
import { config } from "../config.js";
import type { SpendGate } from "../identity/edition.js";
import { openPaidOperation } from "../billing/paid-operation.js";
import { recordGenerationCost } from "../costs/cost-recorder.js";
import { loadDeoverlappedChunks } from "./notes/notes-builder.js";
import {
  OpenRouterEmbeddingProvider,
  vectorToSql,
  type EmbeddingProvider,
} from "./embeddings.js";

export interface IndexSessionOptions {
  spendGate?: SpendGate;
  embedder?: EmbeddingProvider;
  forceEmbeddings?: boolean;
}

export interface PreparedChunkItem {
  source: "note_record" | "transcript";
  sourceId: string;
  chunkIndex: number | null;
  text: string;
}

export interface IndexSessionResult {
  recordsCount: number;
  passagesCount: number;
  hasEmbeddings: boolean;
  costUsd: number | null;
}

const PASSAGE_MAX_CHARS = 700;

/**
 * Checks whether the database has pgvector extension loaded.
 */
export async function dbHasVectorExtension(pool: pg.Pool): Promise<boolean> {
  try {
    const res = await pool.query<{ has_vector: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'vector') AS has_vector`,
    );
    return res.rows[0]?.has_vector ?? false;
  } catch {
    return false;
  }
}

/**
 * Prepares atomic note records (only unsupported=false) and transcript passages
 * (windows of <= 700 chars along line boundaries, with chunk_index).
 */
export async function prepareSessionChunks(
  pool: pg.Pool,
  campaignsDir: string,
  campaignId: string,
  sessionId: number,
): Promise<{ items: PreparedChunkItem[]; recordsCount: number; passagesCount: number }> {
  // 1. Note records (only unsupported=false)
  const recordsRes = await pool.query<{ id: string; text: string }>(
    `SELECT id, text
     FROM note_records
     WHERE campaign_id = $1 AND session_id = $2 AND unsupported = false
     ORDER BY created_at ASC`,
    [campaignId, sessionId],
  );

  const items: PreparedChunkItem[] = [];
  for (const r of recordsRes.rows) {
    items.push({
      source: "note_record",
      sourceId: r.id,
      chunkIndex: null,
      text: r.text,
    });
  }
  const recordsCount = items.length;

  // 2. Transcript passages
  const { chunks } = await loadDeoverlappedChunks(pool, campaignsDir, sessionId);
  let passageSeq = 0;

  for (const c of chunks) {
    let buf: string[] = [];
    let len = 0;

    const flush = () => {
      if (buf.length > 0) {
        items.push({
          source: "transcript",
          sourceId: `${sessionId}/c${c.index}/p${passageSeq++}`,
          chunkIndex: c.index,
          text: buf.join("\n"),
        });
        buf = [];
        len = 0;
      }
    };

    for (const l of c.lines) {
      const line = l.speaker ? `S${l.speaker}: ${l.text}` : l.text;
      if (len + line.length + 1 > PASSAGE_MAX_CHARS && buf.length > 0) {
        flush();
      }
      buf.push(line);
      len += line.length + 1;
    }
    flush();
  }

  const passagesCount = items.length - recordsCount;
  return { items, recordsCount, passagesCount };
}

/**
 * Indexes a session into knowledge_chunks.
 * Embeds if pgvector is available and paid calls are enabled (or custom embedder provided).
 * Falls back to FTS only otherwise.
 */
export async function indexSessionKnowledge(
  pool: pg.Pool,
  campaignsDir: string,
  campaignId: string,
  sessionId: number,
  options: IndexSessionOptions = {},
): Promise<IndexSessionResult> {
  const { items, recordsCount, passagesCount } = await prepareSessionChunks(
    pool,
    campaignsDir,
    campaignId,
    sessionId,
  );

  const hasVector = await dbHasVectorExtension(pool);
  const shouldEmbed =
    hasVector &&
    (options.embedder !== undefined ||
      options.forceEmbeddings === true ||
      (config.paidCallsEnabled && Boolean(config.openrouterApiKey)));

  let vectors: Float32Array[] | null = null;
  let embedModel: string | null = null;
  let embedCostUsd: number | null = null;

  if (shouldEmbed && items.length > 0) {
    const embedder = options.embedder ?? new OpenRouterEmbeddingProvider();
    const paid = await openPaidOperation(
      options.spendGate,
      pool,
      campaignId,
      "knowledge_indexing",
      config.knowledgeEmbedReserveUsd,
    );

    const embedResult = await paid.run(async () => {
      const res = await embedder.embed(items.map((it) => it.text));
      await recordGenerationCost(pool, {
        campaignId,
        sessionId,
        callType: "knowledge_embed",
        model: res.model,
        costUsd: res.costUsd,
        succeeded: true,
        usage: { total_tokens: res.totalTokens },
      });
      return res;
    });

    vectors = embedResult.vectors;
    embedModel = embedResult.model;
    embedCostUsd = embedResult.costUsd;
  }

  // Delete previous chunks for this session and insert new ones
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `DELETE FROM knowledge_chunks WHERE campaign_id = $1 AND session_id = $2`,
      [campaignId, sessionId],
    );

    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const vecSql = vectors && vectors[i] ? vectorToSql(vectors[i]) : null;

      await client.query(
        `INSERT INTO knowledge_chunks (campaign_id, session_id, source, source_id, chunk_index, text, embedding, embedding_model)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          campaignId,
          sessionId,
          it.source,
          it.sourceId,
          it.chunkIndex,
          it.text,
          vecSql,
          embedModel,
        ],
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }

  return {
    recordsCount,
    passagesCount,
    hasEmbeddings: vectors !== null && vectors.length > 0,
    costUsd: embedCostUsd,
  };
}
