import type pg from "pg";
import type { CoreEntity, CoreThread, CoreEntitySourceItem, CoreEntityRole } from "./types.js";

/**
 * node-pg returns BIGINT columns (session id FKs) as strings to avoid silent precision loss,
 * but CoreEntity/CoreThread type these as `number | null` and callers (render.ts sort/filter,
 * the UI's `last_session_id === newestSession` "Pinned & recent" check) rely on that — a raw
 * row leaks a string and breaks every strict-equality comparison downstream. Normalize at the
 * query boundary so callers always get real numbers.
 */
function normalizeEntityRow(row: CoreEntity): CoreEntity {
  return {
    ...row,
    first_session_id: row.first_session_id === null ? null : Number(row.first_session_id),
    last_session_id: row.last_session_id === null ? null : Number(row.last_session_id),
  };
}

function normalizeThreadRow(row: CoreThread): CoreThread {
  return {
    ...row,
    opened_session_id: row.opened_session_id === null ? null : Number(row.opened_session_id),
    last_session_id: row.last_session_id === null ? null : Number(row.last_session_id),
    closed_session_id: row.closed_session_id === null ? null : Number(row.closed_session_id),
  };
}

export async function getActiveCoreEntities(pool: pg.Pool, campaignId: string): Promise<CoreEntity[]> {
  const res = await pool.query<CoreEntity>(
    `SELECT * FROM core_entities
     WHERE campaign_id = $1 AND merged_into_id IS NULL
     ORDER BY pinned DESC, sessions_count DESC, mention_count DESC, canonical_name ASC`,
    [campaignId],
  );
  return res.rows.map(normalizeEntityRow);
}

export async function getCoreEntity(pool: pg.Pool, campaignId: string, id: string): Promise<CoreEntity | null> {
  const res = await pool.query<CoreEntity>(
    `SELECT * FROM core_entities WHERE campaign_id = $1 AND id = $2`,
    [campaignId, id],
  );
  return res.rows[0] ? normalizeEntityRow(res.rows[0]) : null;
}

export async function getCoreThreads(pool: pg.Pool, campaignId: string): Promise<CoreThread[]> {
  const res = await pool.query<CoreThread>(
    `SELECT * FROM core_threads
     WHERE campaign_id = $1
     ORDER BY pinned DESC, CASE WHEN status = 'closed' THEN 1 ELSE 0 END ASC, updated_at DESC`,
    [campaignId],
  );
  return res.rows.map(normalizeThreadRow);
}

export async function getCoreThread(pool: pg.Pool, campaignId: string, id: string): Promise<CoreThread | null> {
  const res = await pool.query<CoreThread>(
    `SELECT * FROM core_threads WHERE campaign_id = $1 AND id = $2`,
    [campaignId, id],
  );
  return res.rows[0] ? normalizeThreadRow(res.rows[0]) : null;
}

export async function insertCoreEntity(
  pool: pg.Pool,
  entity: {
    id?: string;
    campaign_id: string;
    kind: string;
    role?: CoreEntityRole;
    canonical_name: string;
    aliases?: string[];
    summary?: string;
    current_status?: string;
    first_session_id?: number | null;
    last_session_id?: number | null;
    sessions_count?: number;
    mention_count?: number;
    pinned?: boolean;
    locked_fields?: string[];
  },
): Promise<CoreEntity> {
  const res = await pool.query<CoreEntity>(
    `INSERT INTO core_entities (
      id, campaign_id, kind, role, canonical_name, aliases, summary, current_status,
      first_session_id, last_session_id, sessions_count, mention_count, pinned, locked_fields
    ) VALUES (
      COALESCE($1, gen_random_uuid()), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14
    ) RETURNING *`,
    [
      entity.id ?? null,
      entity.campaign_id,
      entity.kind,
      entity.role ?? "none",
      entity.canonical_name,
      entity.aliases ?? [],
      entity.summary ?? "",
      entity.current_status ?? "",
      entity.first_session_id ?? null,
      entity.last_session_id ?? null,
      entity.sessions_count ?? 1,
      entity.mention_count ?? 1,
      entity.pinned ?? false,
      entity.locked_fields ?? [],
    ],
  );
  return normalizeEntityRow(res.rows[0]);
}

export async function updateCoreEntity(
  pool: pg.Pool,
  id: string,
  patch: Partial<CoreEntity>,
): Promise<CoreEntity | null> {
  const fields: string[] = [];
  const values: unknown[] = [id];
  let idx = 2;

  if (patch.kind !== undefined) {
    fields.push(`kind = $${idx++}`);
    values.push(patch.kind);
  }
  if (patch.role !== undefined) {
    fields.push(`role = $${idx++}`);
    values.push(patch.role);
  }
  if (patch.canonical_name !== undefined) {
    fields.push(`canonical_name = $${idx++}`);
    values.push(patch.canonical_name);
  }
  if (patch.aliases !== undefined) {
    fields.push(`aliases = $${idx++}`);
    values.push(patch.aliases);
  }
  if (patch.summary !== undefined) {
    fields.push(`summary = $${idx++}`);
    values.push(patch.summary);
  }
  if (patch.current_status !== undefined) {
    fields.push(`current_status = $${idx++}`);
    values.push(patch.current_status);
  }
  if (patch.last_session_id !== undefined) {
    fields.push(`last_session_id = $${idx++}`);
    values.push(patch.last_session_id);
  }
  if (patch.sessions_count !== undefined) {
    fields.push(`sessions_count = $${idx++}`);
    values.push(patch.sessions_count);
  }
  if (patch.mention_count !== undefined) {
    fields.push(`mention_count = $${idx++}`);
    values.push(patch.mention_count);
  }
  if (patch.pinned !== undefined) {
    fields.push(`pinned = $${idx++}`);
    values.push(patch.pinned);
  }
  if (patch.locked_fields !== undefined) {
    fields.push(`locked_fields = $${idx++}`);
    values.push(patch.locked_fields);
  }
  if (patch.merged_into_id !== undefined) {
    fields.push(`merged_into_id = $${idx++}`);
    values.push(patch.merged_into_id);
  }

  if (fields.length === 0) {
    const existing = await pool.query<CoreEntity>("SELECT * FROM core_entities WHERE id = $1", [id]);
    return existing.rows[0] ? normalizeEntityRow(existing.rows[0]) : null;
  }

  fields.push(`updated_at = now()`);
  const res = await pool.query<CoreEntity>(
    `UPDATE core_entities SET ${fields.join(", ")} WHERE id = $1 RETURNING *`,
    values,
  );
  return res.rows[0] ? normalizeEntityRow(res.rows[0]) : null;
}

export async function refreshCoreEntityType(pool: pg.Pool, entityId: string): Promise<void> {
  await pool.query(
    `WITH types AS (
       SELECT nr.body->>'type' AS kind, count(*) AS frequency, max(nr.session_id) AS last_session
       FROM core_entity_sources ces
       JOIN note_records nr ON nr.id = ces.note_record_id AND nr.kind = 'entity'
       WHERE ces.core_entity_id = $1
         AND nr.body->>'type' IN ('character', 'item', 'place', 'monster', 'event', 'faction', 'quest')
       GROUP BY nr.body->>'type'
     )
     UPDATE core_entities SET kind = (
       SELECT kind FROM types ORDER BY frequency DESC, last_session DESC, kind LIMIT 1
     ) WHERE id = $1 AND NOT ('kind' = ANY(locked_fields)) AND EXISTS (SELECT 1 FROM types)`,
    [entityId],
  );
}

export async function linkCoreEntitySource(
  pool: pg.Pool,
  coreEntityId: string,
  noteRecordId: string,
): Promise<void> {
  await pool.query(
    `INSERT INTO core_entity_sources (core_entity_id, note_record_id)
     VALUES ($1, $2)
     ON CONFLICT DO NOTHING`,
    [coreEntityId, noteRecordId],
  );
  await refreshCoreEntityType(pool, coreEntityId);
}

export async function getCoreEntitySources(
  pool: pg.Pool,
  coreEntityId: string,
): Promise<string[]> {
  const res = await pool.query<{ note_record_id: string }>(
    `SELECT note_record_id FROM core_entity_sources WHERE core_entity_id = $1`,
    [coreEntityId],
  );
  return res.rows.map((r) => r.note_record_id);
}

export async function getCoreEntitySourcesDetailed(
  pool: pg.Pool,
  campaignId: string,
): Promise<Map<string, CoreEntitySourceItem[]>> {
  const res = await pool.query<{
    core_entity_id: string;
    id: string;
    session_id: string | number;
    text: string;
    quotes: unknown;
  }>(
    `SELECT ces.core_entity_id, nr.id, nr.session_id, nr.text, nr.quotes
     FROM core_entity_sources ces
     JOIN note_records nr ON ces.note_record_id = nr.id
     WHERE nr.campaign_id = $1`,
    [campaignId],
  );
  const map = new Map<string, CoreEntitySourceItem[]>();
  for (const r of res.rows) {
    const list = map.get(r.core_entity_id) ?? [];
    list.push({
      id: r.id,
      sessionId: Number(r.session_id),
      text: r.text,
      quotes: r.quotes,
    });
    map.set(r.core_entity_id, list);
  }
  return map;
}

export async function insertCoreThread(
  pool: pg.Pool,
  thread: {
    id?: string;
    campaign_id: string;
    kind: string;
    title: string;
    summary?: string;
    status?: string;
    opened_session_id?: number | null;
    last_session_id?: number | null;
    closed_session_id?: number | null;
    pinned?: boolean;
    locked_fields?: string[];
  },
): Promise<CoreThread> {
  const res = await pool.query<CoreThread>(
    `INSERT INTO core_threads (
      id, campaign_id, kind, title, summary, status,
      opened_session_id, last_session_id, closed_session_id, pinned, locked_fields
    ) VALUES (
      COALESCE($1, gen_random_uuid()), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11
    ) RETURNING *`,
    [
      thread.id ?? null,
      thread.campaign_id,
      thread.kind,
      thread.title,
      thread.summary ?? "",
      thread.status ?? "open",
      thread.opened_session_id ?? null,
      thread.last_session_id ?? null,
      thread.closed_session_id ?? null,
      thread.pinned ?? false,
      thread.locked_fields ?? [],
    ],
  );
  return normalizeThreadRow(res.rows[0]);
}

export async function updateCoreThread(
  pool: pg.Pool,
  id: string,
  patch: Partial<CoreThread>,
): Promise<CoreThread | null> {
  const fields: string[] = [];
  const values: unknown[] = [id];
  let idx = 2;

  if (patch.title !== undefined) {
    fields.push(`title = $${idx++}`);
    values.push(patch.title);
  }
  if (patch.summary !== undefined) {
    fields.push(`summary = $${idx++}`);
    values.push(patch.summary);
  }
  if (patch.status !== undefined) {
    fields.push(`status = $${idx++}`);
    values.push(patch.status);
  }
  if (patch.last_session_id !== undefined) {
    fields.push(`last_session_id = $${idx++}`);
    values.push(patch.last_session_id);
  }
  if (patch.closed_session_id !== undefined) {
    fields.push(`closed_session_id = $${idx++}`);
    values.push(patch.closed_session_id);
  }
  if (patch.pinned !== undefined) {
    fields.push(`pinned = $${idx++}`);
    values.push(patch.pinned);
  }
  if (patch.locked_fields !== undefined) {
    fields.push(`locked_fields = $${idx++}`);
    values.push(patch.locked_fields);
  }

  if (fields.length === 0) {
    const existing = await pool.query<CoreThread>("SELECT * FROM core_threads WHERE id = $1", [id]);
    return existing.rows[0] ? normalizeThreadRow(existing.rows[0]) : null;
  }

  fields.push(`updated_at = now()`);
  const res = await pool.query<CoreThread>(
    `UPDATE core_threads SET ${fields.join(", ")} WHERE id = $1 RETURNING *`,
    values,
  );
  return res.rows[0] ? normalizeThreadRow(res.rows[0]) : null;
}

export async function linkCoreThreadSource(
  pool: pg.Pool,
  coreThreadId: string,
  noteRecordId: string,
): Promise<void> {
  await pool.query(
    `INSERT INTO core_thread_sources (core_thread_id, note_record_id)
     VALUES ($1, $2)
     ON CONFLICT DO NOTHING`,
    [coreThreadId, noteRecordId],
  );
}

export async function mergeCoreEntities(
  pool: pg.Pool,
  campaignId: string,
  sourceId: string,
  intoId: string,
): Promise<{ source: CoreEntity; target: CoreEntity }> {
  const source = await getCoreEntity(pool, campaignId, sourceId);
  if (!source) throw new Error(`Source entity not found: ${sourceId}`);
  const target = await getCoreEntity(pool, campaignId, intoId);
  if (!target) throw new Error(`Target entity not found: ${intoId}`);

  // Mark source entity merged
  const updatedSource = await updateCoreEntity(pool, sourceId, { merged_into_id: intoId });

  // Move sources from source to target
  await pool.query(
    `INSERT INTO core_entity_sources (core_entity_id, note_record_id)
     SELECT $1, note_record_id FROM core_entity_sources WHERE core_entity_id = $2
     ON CONFLICT DO NOTHING`,
    [intoId, sourceId],
  );
  await pool.query(
    `DELETE FROM core_entity_sources WHERE core_entity_id = $1`,
    [sourceId],
  );
  await refreshCoreEntityType(pool, intoId);

  // Combine aliases: target aliases + source canonical_name + source aliases (deduped, excluding target canonical_name)
  const combinedAliases = Array.from(
    new Set([
      ...target.aliases,
      source.canonical_name,
      ...source.aliases,
    ]),
  ).filter((a) => a !== target.canonical_name);

  // Combine mention count & sessions count
  const updatedTarget = await updateCoreEntity(pool, intoId, {
    aliases: combinedAliases,
    mention_count: target.mention_count + source.mention_count,
    sessions_count: Math.max(target.sessions_count, source.sessions_count),
  });

  return { source: updatedSource!, target: updatedTarget! };
}

export async function splitCoreEntity(
  pool: pg.Pool,
  campaignId: string,
  sourceId: string,
  splitData: { aliasesOrSourceIds: string[]; newName?: string },
): Promise<{ source: CoreEntity; newEntity: CoreEntity }> {
  const source = await getCoreEntity(pool, campaignId, sourceId);
  if (!source) throw new Error(`Entity not found: ${sourceId}`);

  const splitItems = splitData.aliasesOrSourceIds;
  const isUuid = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

  const sourceIdsToMove = splitItems.filter(isUuid);
  const aliasesToMove = splitItems.filter((s) => !isUuid(s));

  // Determine new canonical name
  const newName = splitData.newName || aliasesToMove[0] || `${source.canonical_name} (копия)`;
  const remainingAliases = source.aliases.filter((a) => !aliasesToMove.includes(a) && a !== newName);
  const newAliases = aliasesToMove.filter((a) => a !== newName);

  // Create new entity
  const newEntity = await insertCoreEntity(pool, {
    campaign_id: campaignId,
    kind: source.kind,
    role: source.role,
    canonical_name: newName,
    aliases: newAliases,
    summary: source.summary,
    current_status: source.current_status,
    first_session_id: source.first_session_id,
    last_session_id: source.last_session_id,
    sessions_count: 1,
    mention_count: Math.max(1, sourceIdsToMove.length || 1),
    pinned: false,
  });

  // Move selected note sources if any
  for (const srcRecordId of sourceIdsToMove) {
    await linkCoreEntitySource(pool, newEntity.id, srcRecordId);
    await pool.query(
      `DELETE FROM core_entity_sources WHERE core_entity_id = $1 AND note_record_id = $2`,
      [sourceId, srcRecordId],
    );
  }

  await refreshCoreEntityType(pool, sourceId);
  // Update original entity aliases
  const updatedSource = await updateCoreEntity(pool, sourceId, {
    aliases: remainingAliases,
  });

  return { source: updatedSource!, newEntity };
}
