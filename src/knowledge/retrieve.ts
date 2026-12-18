import type pg from "pg";
import {
  OpenRouterEmbeddingProvider,
  type EmbeddingProvider,
  vectorToSql,
} from "./embeddings.js";
import { recordGenerationCost } from "../costs/cost-recorder.js";

export interface RetrievedChunk {
  id: string;
  source: "note_record" | "transcript";
  sourceId: string;
  sessionId: number;
  chunkIndex: number | null;
  text: string;
  noteKey?: string | null;
  score?: number;
  vector?: Float32Array | null;
}

export interface RetrievalResult {
  records: RetrievedChunk[];
  passages: RetrievedChunk[];
  sessionIdFilter?: number;
}

export interface RetrieveOptions {
  sessionId?: string | number;
  embedder?: EmbeddingProvider;
}

// Intentional Cyrillic: the app supports Russian-language sessions, so questions
// like "what happened on 10 сентября" or "в прошлой сессии" must resolve to a
// session. These are Russian month stems (matched as prefixes, which covers the
// genitive/prepositional forms) and Russian relative-session cues.
const RUSSIAN_MONTHS: Record<string, number> = {
  январ: 1,
  феврал: 2,
  март: 3,
  апрел: 4,
  ма: 5,
  июн: 6,
  июл: 7,
  август: 8,
  сентябр: 9,
  октябр: 10,
  ноябр: 11,
  декабр: 12,
};

const ENGLISH_MONTHS: Record<string, number> = {
  january: 1,
  jan: 1,
  february: 2,
  feb: 2,
  march: 3,
  mar: 3,
  april: 4,
  apr: 4,
  may: 5,
  june: 6,
  jun: 6,
  july: 7,
  jul: 7,
  august: 8,
  aug: 8,
  september: 9,
  sep: 9,
  sept: 9,
  october: 10,
  oct: 10,
  november: 11,
  nov: 11,
  december: 12,
  dec: 12,
};

interface GameSessionRow {
  id: number;
  slug: string;
  name: string;
  created_at: Date;
}

/**
 * Extracts a session filter from either:
 * - an explicit sessionId parameter (id or slug)
 * - date patterns in question text:
 *   - "10.09" (DD.MM)
 *   - "10 сентября"
 *   - "September 10"
 *   - "last session" / "прошлой сессии" / "последняя сессия"
 */
export async function extractSessionFilter(
  pool: pg.Pool,
  campaignId: string,
  question: string,
  explicitSessionId?: string | number,
): Promise<number | undefined> {
  const sessionsRes = await pool.query<GameSessionRow>(
    `SELECT id, slug, name, created_at
     FROM game_sessions
     WHERE campaign_id = $1 AND deleted_at IS NULL
     ORDER BY created_at DESC, id DESC`,
    [campaignId],
  );
  const sessions = sessionsRes.rows.map((s) => ({
    id: Number(s.id),
    slug: s.slug,
    name: s.name,
    created_at: s.created_at,
  }));
  if (sessions.length === 0) return undefined;

  // 1. Explicit sessionId provided
  if (explicitSessionId !== undefined && explicitSessionId !== null && explicitSessionId !== "") {
    const isNum = typeof explicitSessionId === "number" || /^\d+$/.test(String(explicitSessionId));
    if (isNum) {
      const match = sessions.find((s) => s.id === Number(explicitSessionId));
      if (match) return match.id;
    }
    const slugMatch = sessions.find((s) => s.slug === String(explicitSessionId));
    if (slugMatch) return slugMatch.id;
  }

  // 2. Relative session references: "last session" / "прошлой сессии"
  const isRelativeLast =
    /(?:^|[^\p{L}\p{N}])(last\s+session|прошл(?:ая|ой|ую)\s+сесси[ияю]|последн(?:яя|ей|юю)\s+сесси[ияю])(?=[^\p{L}\p{N}]|$)/iu.test(
      question,
    );
  if (isRelativeLast) {
    return sessions[0].id;
  }

  // 3. Date in question
  let targetDay: number | undefined;
  let targetMonth: number | undefined;

  // Pattern A: DD.MM (e.g. "10.09")
  const ddMmMatch = question.match(/(?:^|[^\p{L}\p{N}])([0-3]?\d)\.([0-1]?\d)(?=[^\p{L}\p{N}]|$)/u);
  if (ddMmMatch) {
    targetDay = Number.parseInt(ddMmMatch[1], 10);
    targetMonth = Number.parseInt(ddMmMatch[2], 10);
  }

  // Pattern B: Russian date (e.g. "10 сентября", "10-го сентября")
  if (!targetDay) {
    const ruMatch = question.match(
      /(?:^|[^\p{L}\p{N}])([0-3]?\d)[-\s]*(?:го\s+)?(январ[яе]?|феврал[яе]?|марта?|апрел[яе]?|ма[яе]|июн[яе]?|июл[яе]?|августа?|сентябр[яе]?|октябр[яе]?|ноябр[яе]?|декабр[яе]?)(?=[^\p{L}\p{N}]|$)/iu,
    );
    if (ruMatch) {
      targetDay = Number.parseInt(ruMatch[1], 10);
      const mStr = ruMatch[2].toLowerCase();
      for (const [prefix, mNum] of Object.entries(RUSSIAN_MONTHS)) {
        if (mStr.startsWith(prefix)) {
          targetMonth = mNum;
          break;
        }
      }
    }
  }

  // Pattern C: English date (e.g. "September 10" or "10th September")
  if (!targetDay) {
    const enMonthDayMatch = question.match(
      /(?:^|[^\p{L}\p{N}])(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)\s+([0-3]?\d)(?:st|nd|rd|th)?(?=[^\p{L}\p{N}]|$)/iu,
    );
    if (enMonthDayMatch) {
      targetMonth = ENGLISH_MONTHS[enMonthDayMatch[1].toLowerCase()];
      targetDay = Number.parseInt(enMonthDayMatch[2], 10);
    } else {
      const enDayMonthMatch = question.match(
        /(?:^|[^\p{L}\p{N}])([0-3]?\d)(?:st|nd|rd|th)?\s+(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)(?=[^\p{L}\p{N}]|$)/iu,
      );
      if (enDayMonthMatch) {
        targetDay = Number.parseInt(enDayMonthMatch[1], 10);
        targetMonth = ENGLISH_MONTHS[enDayMonthMatch[2].toLowerCase()];
      }
    }
  }

  if (targetDay !== undefined && targetMonth !== undefined) {
    const dStr = String(targetDay).padStart(2, "0");
    const mStr = String(targetMonth).padStart(2, "0");
    const dayDotMonth = `${dStr}.${mStr}`;
    const isoDatePart = `-${mStr}-${dStr}`;

    for (const s of sessions) {
      if (s.slug.includes(dayDotMonth) || s.slug.includes(isoDatePart) || s.name.includes(dayDotMonth)) {
        return s.id;
      }
      const createdAt = new Date(s.created_at);
      if (
        (createdAt.getUTCDate() === targetDay && createdAt.getUTCMonth() + 1 === targetMonth) ||
        (createdAt.getDate() === targetDay && createdAt.getMonth() + 1 === targetMonth)
      ) {
        return s.id;
      }
    }
  }

  return undefined;
}

function parseVectorString(raw: string | null): Float32Array | null {
  if (!raw || typeof raw !== "string" || !raw.startsWith("[")) return null;
  try {
    const parts = raw.slice(1, -1).split(",");
    const arr = new Float32Array(parts.length);
    for (let i = 0; i < parts.length; i++) {
      arr[i] = Number.parseFloat(parts[i]);
    }
    return arr;
  } catch {
    return null;
  }
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
  }
  return dot;
}

/**
 * Builds FTS query terms from the question with simple-config prefix matching (:*)
 * for basic morphological inflection handling in Russian and English.
 */
export function buildFtsQuery(question: string): string {
  const terms = question
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .trim()
    .split(/\s+/)
    .filter((w) => w.length >= 2);

  if (terms.length === 0) return "";
  // Join words with OR and wildcard :*
  return terms.map((t) => `${t}:*`).join(" | ");
}

/**
 * Executes hybrid search (vector cosine + ts_rank FTS via RRF)
 * with session filtering and MMR / dedup (cosine > 0.92, note record key).
 * Returns top-8 records and top-3 passages.
 */
export async function retrieveKnowledge(
  pool: pg.Pool,
  campaignId: string,
  question: string,
  options: RetrieveOptions = {},
): Promise<RetrievalResult> {
  const sessionIdFilter = await extractSessionFilter(
    pool,
    campaignId,
    question,
    options.sessionId,
  );

  // Check if embeddings exist in knowledge_chunks for this campaign
  const hasEmbeddingsRes = await pool.query<{ has_embeddings: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM knowledge_chunks
       WHERE campaign_id = $1 AND embedding IS NOT NULL
     ) AS has_embeddings`,
    [campaignId],
  );
  const hasEmbeddings = hasEmbeddingsRes.rows[0]?.has_embeddings ?? false;

  let queryVector: Float32Array | null = null;
  if (hasEmbeddings) {
    try {
      const embedder = options.embedder ?? new OpenRouterEmbeddingProvider();
      const embedRes = await embedder.embed([question], true);
      queryVector = embedRes.vectors[0] ?? null;
      await recordGenerationCost(pool, {
        campaignId,
        sessionId: sessionIdFilter,
        callType: "knowledge_embed",
        model: embedRes.model,
        costUsd: embedRes.costUsd,
        succeeded: true,
        usage: { total_tokens: embedRes.totalTokens },
      });
    } catch (err) {
      console.warn("[retrieveKnowledge] embedding question failed, falling back to FTS only:", err);
      queryVector = null;
    }
  }

  // 1. Vector Search
  const vectorCandidates: RetrievedChunk[] = [];
  if (queryVector) {
    const qVecSql = vectorToSql(queryVector);
    const sql = `
      SELECT kc.id, kc.campaign_id, kc.session_id, kc.source, kc.source_id, kc.chunk_index, kc.text,
             kc.embedding::text AS raw_embedding,
             nr.key AS note_key,
             (kc.embedding <=> $2::vector) AS distance
      FROM knowledge_chunks kc
      LEFT JOIN note_records nr ON kc.source = 'note_record' AND kc.source_id = nr.id::text
      WHERE kc.campaign_id = $1
        ${sessionIdFilter !== undefined ? "AND kc.session_id = $3" : ""}
        AND kc.embedding IS NOT NULL
      ORDER BY distance ASC
      LIMIT 50`;

    const params: unknown[] = sessionIdFilter !== undefined
      ? [campaignId, qVecSql, sessionIdFilter]
      : [campaignId, qVecSql];

    const res = await pool.query<{
      id: string;
      source: "note_record" | "transcript";
      source_id: string;
      session_id: string | number;
      chunk_index: number | null;
      text: string;
      note_key: string | null;
      raw_embedding: string | null;
      distance: number;
    }>(sql, params);

    for (const r of res.rows) {
      vectorCandidates.push({
        id: r.id,
        source: r.source,
        sourceId: r.source_id,
        sessionId: Number(r.session_id),
        chunkIndex: r.chunk_index !== null ? Number(r.chunk_index) : null,
        text: r.text,
        noteKey: r.note_key,
        vector: parseVectorString(r.raw_embedding),
      });
    }
  }

  // 2. FTS Search
  const ftsCandidates: RetrievedChunk[] = [];
  const ftsQuery = buildFtsQuery(question);
  if (ftsQuery) {
    try {
      const sql = `
        SELECT kc.id, kc.campaign_id, kc.session_id, kc.source, kc.source_id, kc.chunk_index, kc.text,
               kc.embedding::text AS raw_embedding,
               nr.key AS note_key,
               ts_rank(kc.tsv, to_tsquery('simple', $2)) AS rank
        FROM knowledge_chunks kc
        LEFT JOIN note_records nr ON kc.source = 'note_record' AND kc.source_id = nr.id::text
        WHERE kc.campaign_id = $1
          ${sessionIdFilter !== undefined ? "AND kc.session_id = $3" : ""}
          AND kc.tsv @@ to_tsquery('simple', $2)
        ORDER BY rank DESC
        LIMIT 50`;

      const params: unknown[] = sessionIdFilter !== undefined
        ? [campaignId, ftsQuery, sessionIdFilter]
        : [campaignId, ftsQuery];

      const res = await pool.query<{
        id: string;
        source: "note_record" | "transcript";
        source_id: string;
        session_id: string | number;
        chunk_index: number | null;
        text: string;
        note_key: string | null;
        raw_embedding: string | null;
        rank: number;
      }>(sql, params);

      for (const r of res.rows) {
        ftsCandidates.push({
          id: r.id,
          source: r.source,
          sourceId: r.source_id,
          sessionId: Number(r.session_id),
          chunkIndex: r.chunk_index !== null ? Number(r.chunk_index) : null,
          text: r.text,
          noteKey: r.note_key,
          vector: parseVectorString(r.raw_embedding),
        });
      }
    } catch {
      // If to_tsquery failed (syntax edge-cases), try plainto_tsquery fallback
      try {
        const fallbackSql = `
          SELECT kc.id, kc.campaign_id, kc.session_id, kc.source, kc.source_id, kc.chunk_index, kc.text,
                 kc.embedding::text AS raw_embedding,
                 nr.key AS note_key,
                 ts_rank(kc.tsv, plainto_tsquery('simple', $2)) AS rank
          FROM knowledge_chunks kc
          LEFT JOIN note_records nr ON kc.source = 'note_record' AND kc.source_id = nr.id::text
          WHERE kc.campaign_id = $1
            ${sessionIdFilter !== undefined ? "AND kc.session_id = $3" : ""}
            AND kc.tsv @@ plainto_tsquery('simple', $2)
          ORDER BY rank DESC
          LIMIT 50`;

        const params: unknown[] = sessionIdFilter !== undefined
          ? [campaignId, question, sessionIdFilter]
          : [campaignId, question];

        const res = await pool.query<{
          id: string;
          source: "note_record" | "transcript";
          source_id: string;
          session_id: string | number;
          chunk_index: number | null;
          text: string;
          note_key: string | null;
          raw_embedding: string | null;
          rank: number;
        }>(fallbackSql, params);

        for (const r of res.rows) {
          ftsCandidates.push({
            id: r.id,
            source: r.source,
            sourceId: r.source_id,
            sessionId: Number(r.session_id),
            chunkIndex: r.chunk_index !== null ? Number(r.chunk_index) : null,
            text: r.text,
            noteKey: r.note_key,
            vector: parseVectorString(r.raw_embedding),
          });
        }
      } catch {
        // Ignored
      }
    }
  }

  // 3. Reciprocal Rank Fusion (RRF)
  const RRF_K = 60;
  const candidateMap = new Map<string, { item: RetrievedChunk; score: number }>();

  vectorCandidates.forEach((item, rank) => {
    const entry = candidateMap.get(item.id) ?? { item, score: 0 };
    entry.score += 1 / (RRF_K + rank + 1);
    if (!entry.item.vector && item.vector) entry.item.vector = item.vector;
    if (!entry.item.noteKey && item.noteKey) entry.item.noteKey = item.noteKey;
    candidateMap.set(item.id, entry);
  });

  ftsCandidates.forEach((item, rank) => {
    const entry = candidateMap.get(item.id) ?? { item, score: 0 };
    entry.score += 1 / (RRF_K + rank + 1);
    if (!entry.item.vector && item.vector) entry.item.vector = item.vector;
    if (!entry.item.noteKey && item.noteKey) entry.item.noteKey = item.noteKey;
    candidateMap.set(item.id, entry);
  });

  const rankedCandidates = Array.from(candidateMap.values())
    .sort((a, b) => b.score - a.score)
    .map((c) => ({ ...c.item, score: c.score }));

  // 4. MMR & Deduplication
  // Rule: near-duplicates (cosine > 0.92 or same key of note record from different sessions) take <= 1 slot.
  // Result: top-8 records + top-3 passages.
  const selectedRecords: RetrievedChunk[] = [];
  const selectedPassages: RetrievedChunk[] = [];

  for (const cand of rankedCandidates) {
    if (cand.source === "note_record") {
      if (selectedRecords.length >= 8) continue;

      // Check key deduplication
      if (cand.noteKey && selectedRecords.some((r) => r.noteKey === cand.noteKey)) {
        continue;
      }

      // Check cosine similarity near-duplicate (> 0.92)
      if (cand.vector) {
        const isNearDup = selectedRecords.some(
          (r) => r.vector && cosineSimilarity(cand.vector!, r.vector) > 0.92,
        );
        if (isNearDup) continue;
      }

      selectedRecords.push(cand);
    } else if (cand.source === "transcript") {
      if (selectedPassages.length >= 3) continue;

      // Check cosine similarity near-duplicate (> 0.92)
      if (cand.vector) {
        const isNearDup = selectedPassages.some(
          (p) => p.vector && cosineSimilarity(cand.vector!, p.vector) > 0.92,
        );
        if (isNearDup) continue;
      }

      selectedPassages.push(cand);
    }

    if (selectedRecords.length >= 8 && selectedPassages.length >= 3) {
      break;
    }
  }

  return {
    records: selectedRecords,
    passages: selectedPassages,
    sessionIdFilter,
  };
}
