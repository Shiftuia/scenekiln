import type pg from "pg";
import type { ObjectStore } from "../storage/object-store.js";

/**
 * Deletes chunk transcript text (not the scene image or the analysis/facts
 * already extracted from it) once the chunk is older than
 * TRANSCRIPT_RETENTION_DAYS (config.ts default 365, matching the Israeli
 * Privacy Protection Law minimum — see the operator's privacy notes (not in this repository)/
 * scenekiln-israel-privacy-minimum.md). 0 = keep forever. Mirrors
 * recap/retention.ts's shape (same sweep-on-boot-and-daily caller in
 * index.ts) but targets `chunks.transcript_key` instead of
 * `game_sessions.recap`.
 */
export async function sweepExpiredTranscripts(
  pool: pg.Pool,
  objectStore: ObjectStore,
  retentionDays: number,
): Promise<number> {
  if (retentionDays <= 0) return 0;

  const expired = await pool.query<{ id: number; transcript_key: string }>(
    `SELECT id, transcript_key
     FROM chunks
     WHERE transcript_key IS NOT NULL
       AND completed_at IS NOT NULL
       AND completed_at < now() - ($1 || ' days')::interval`,
    [retentionDays],
  );

  for (const row of expired.rows) {
    await objectStore.deleteObject(row.transcript_key).catch((err) => {
      console.error(`[transcript-retention] failed to delete transcript object ${row.transcript_key} for chunk ${row.id}:`, err);
    });
    await pool.query(`UPDATE chunks SET transcript_key = NULL WHERE id = $1`, [row.id]);
  }

  return expired.rowCount ?? 0;
}
