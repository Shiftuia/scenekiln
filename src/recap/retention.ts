import type pg from "pg";
import type { ObjectStore } from "../storage/object-store.js";

/**
 * Deletes recap audio (the TTS-narrated clips, not raw session audio —
 * that's already deleted post-transcription per DELETE_AUDIO_AFTER_PROCESSING)
 * once it's older than RECAP_AUDIO_RETENTION_DAYS. 0 = keep forever
 * (config.ts default), matching the decision doc; this sweep is what makes
 * that number mean something instead of just documenting an unenforced
 * intent.
 *
 * Only the audio blobs and their content-type/audioKey fields are cleared
 * from the record — script/segments text/captions stay, so the
 * graph/export/transcript-derived data this task is NOT about is untouched.
 * recap.error is set so recap-store's manifest() (which already treats a
 * READY record with no audio as "not actually playable") surfaces a real
 * reason instead of looking stuck.
 */
export async function sweepExpiredRecapAudio(
  pool: pg.Pool,
  objectStore: ObjectStore,
  retentionDays: number,
): Promise<number> {
  if (retentionDays <= 0) return 0;

  const expired = await pool.query<{ id: number; audio_path: string | null; segments: { audioKey?: string }[] | null }>(
    `SELECT id, recap->>'audioPath' AS audio_path, recap->'segments' AS segments
     FROM game_sessions
     WHERE recap->>'status' = 'READY'
       AND (
         recap->>'audioPath' IS NOT NULL
         OR EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(recap->'segments', '[]'::jsonb)) seg WHERE seg->>'audioKey' IS NOT NULL)
       )
       AND (recap->>'generatedAt')::timestamptz < now() - ($1 || ' days')::interval`,
    [retentionDays],
  );

  for (const row of expired.rows) {
    if (row.audio_path) {
      await objectStore.deleteObject(row.audio_path).catch((err) => {
        console.error(`[recap-retention] failed to delete audio object ${row.audio_path} for session ${row.id}:`, err);
      });
    }
    for (const segment of row.segments ?? []) {
      if (!segment.audioKey) continue;
      await objectStore.deleteObject(segment.audioKey).catch((err) => {
        console.error(`[recap-retention] failed to delete segment audio object ${segment.audioKey} for session ${row.id}:`, err);
      });
    }
    await pool.query(
      `UPDATE game_sessions
       SET recap = (recap - 'audioPath' - 'audioMimeType')
         || jsonb_build_object(
              'segments', (
                SELECT COALESCE(jsonb_agg(seg - 'audioKey'), '[]'::jsonb)
                FROM jsonb_array_elements(COALESCE(recap->'segments', '[]'::jsonb)) seg
              ),
              'error', 'Recap audio deleted after RECAP_AUDIO_RETENTION_DAYS days (retention policy).'
            ),
         updated_at = now()
       WHERE id = $1`,
      [row.id],
    );
  }

  return expired.rowCount ?? 0;
}
