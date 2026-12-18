import type pg from "pg";
import { usdToMicros } from "../../costs/money.js";
import type { ExtractNotesResult } from "./generator.js";
import type { SessionNotesData } from "./schema.js";
import { normLine } from "./overlap.js";

export const NOTES_PROMPT_VERSION = "k2-v2";

export interface SessionNotesRow {
  id: string;
  campaign_id: string;
  session_id: number;
  model: string;
  prompt_version: string;
  status: "pending" | "running" | "done" | "failed" | "skipped_insufficient_balance";
  raw_json: unknown;
  metrics: unknown;
  cost_micros: number;
  created_at: string;
  updated_at: string;
}

export interface NoteRecordRow {
  id: string;
  campaign_id: string;
  session_id: number;
  notes_id: string;
  kind: "entity" | "relation" | "thread" | "place";
  key: string;
  body: unknown;
  text: string;
  quotes: unknown;
  unsupported: boolean;
  created_at: string;
}

export async function getSessionNotes(
  pool: pg.Pool,
  campaignId: string,
  sessionId: number,
): Promise<SessionNotesRow | undefined> {
  const res = await pool.query<Omit<SessionNotesRow, "cost_micros"> & { cost_micros: string | number }>(
    `SELECT id, campaign_id, session_id, model, prompt_version, status, raw_json, metrics, cost_micros, created_at, updated_at
     FROM session_notes
     WHERE campaign_id = $1 AND session_id = $2`,
    [campaignId, sessionId],
  );
  const row = res.rows[0];
  if (!row) return undefined;
  return {
    ...row,
    cost_micros: Number(row.cost_micros),
  };
}

export async function setSessionNotesStatus(
  pool: pg.Pool,
  campaignId: string,
  sessionId: number,
  status: "pending" | "running" | "done" | "failed" | "skipped_insufficient_balance",
  error?: string,
): Promise<void> {
  await pool.query(
    `INSERT INTO session_notes (campaign_id, session_id, model, prompt_version, status, metrics, updated_at)
     VALUES ($1, $2, 'unknown', $3, $4, $5, now())
     ON CONFLICT (session_id) DO UPDATE
     SET status = $4,
         metrics = CASE WHEN $5::jsonb IS NOT NULL THEN COALESCE(session_notes.metrics, '{}'::jsonb) || $5::jsonb ELSE session_notes.metrics END,
         updated_at = now()`,
    [campaignId, sessionId, NOTES_PROMPT_VERSION, status, error ? JSON.stringify({ error }) : null],
  );
}

export async function saveSessionNotes(
  pool: pg.Pool,
  campaignId: string,
  sessionId: number,
  result: ExtractNotesResult,
): Promise<string> {
  const costMicros = usdToMicros(result.costUsd);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Upsert session_notes
    const notesRes = await client.query<{ id: string }>(
      `INSERT INTO session_notes (campaign_id, session_id, model, prompt_version, status, raw_json, metrics, cost_micros, updated_at)
       VALUES ($1, $2, $3, $4, 'done', $5, $6, $7, now())
       ON CONFLICT (session_id) DO UPDATE
       SET model = $3,
           prompt_version = $4,
           status = 'done',
           raw_json = $5,
           metrics = $6,
           cost_micros = $7,
           updated_at = now()
       RETURNING id`,
      [
        campaignId,
        sessionId,
        result.model,
        NOTES_PROMPT_VERSION,
        JSON.stringify(result.rawJson),
        JSON.stringify(result.metrics),
        costMicros,
      ],
    );
    const notesId = notesRes.rows[0].id;

    // Delete existing note_records for this session
    await client.query(`DELETE FROM note_records WHERE notes_id = $1`, [notesId]);

    // Insert atomic note_records
    const data: SessionNotesData = result.data;

    // 1. Entities
    for (const entity of data.entities) {
      const key = normLine(entity.name);
      const text = `${entity.name} (${entity.type}/${entity.role}): ${entity.description}. Status: ${entity.status}. Aliases: ${entity.aliases.join(", ")}`;
      await client.query(
        `INSERT INTO note_records (campaign_id, session_id, notes_id, kind, key, body, text, quotes, unsupported)
         VALUES ($1, $2, $3, 'entity', $4, $5, $6, $7, $8)`,
        [
          campaignId,
          sessionId,
          notesId,
          key,
          JSON.stringify(entity),
          text,
          JSON.stringify(entity.quotes),
          entity.unsupported ?? false,
        ],
      );
    }

    // 2. Relations
    for (const rel of data.relations) {
      const key = `${normLine(rel.from)}|${normLine(rel.to)}`;
      const text = `${rel.from} -> ${rel.label} (${rel.type_hint}) -> ${rel.to} [when: ${rel.when}, certainty: ${rel.certainty}]`;
      const quotes = rel.quote ? [rel.quote] : [];
      await client.query(
        `INSERT INTO note_records (campaign_id, session_id, notes_id, kind, key, body, text, quotes, unsupported)
         VALUES ($1, $2, $3, 'relation', $4, $5, $6, $7, $8)`,
        [
          campaignId,
          sessionId,
          notesId,
          key,
          JSON.stringify(rel),
          text,
          JSON.stringify(quotes),
          rel.unsupported ?? false,
        ],
      );
    }

    // 3. Threads
    for (const th of data.threads) {
      const key = normLine(th.title);
      const text = `Thread: ${th.title} [${th.status}]: ${th.description}. Given by: ${th.given_by}. Involved: ${th.involved.join(", ")}`;
      const quotes = th.quote ? [th.quote] : [];
      await client.query(
        `INSERT INTO note_records (campaign_id, session_id, notes_id, kind, key, body, text, quotes, unsupported)
         VALUES ($1, $2, $3, 'thread', $4, $5, $6, $7, $8)`,
        [
          campaignId,
          sessionId,
          notesId,
          key,
          JSON.stringify(th),
          text,
          JSON.stringify(quotes),
          th.unsupported ?? false,
        ],
      );
    }

    // 4. Places/Route
    for (const rt of data.route) {
      const key = normLine(rt.place);
      const text = `Place: ${rt.place}${rt.parent ? ` in ${rt.parent}` : ""}. What happened: ${rt.what_happened} (chunks ${rt.chunk_from}-${rt.chunk_to})`;
      const quotes = rt.quote ? [rt.quote] : [];
      await client.query(
        `INSERT INTO note_records (campaign_id, session_id, notes_id, kind, key, body, text, quotes, unsupported)
         VALUES ($1, $2, $3, 'place', $4, $5, $6, $7, $8)`,
        [
          campaignId,
          sessionId,
          notesId,
          key,
          JSON.stringify(rt),
          text,
          JSON.stringify(quotes),
          rt.unsupported ?? false,
        ],
      );
    }

    await client.query("COMMIT");
    return notesId;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
