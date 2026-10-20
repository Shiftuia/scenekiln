import type pg from "pg";

/**
 * `pg_advisory_lock` classid namespace for per-session chunk-processing
 * locks — distinct from the schema-migration lock (`db/migrate.ts`'s
 * `727391`, a single-key lock with no classid) so the two can never collide.
 */
const CHUNK_SESSION_LOCK_CLASSID = 84210;

/**
 * ADR 0001 card 3 step 3: mutual exclusion for `chunk.process` jobs on the
 * same session, run outside the in-process `RecordingController` queue's
 * single-threaded ordering guarantee. pg-boss's own `singletonKey` on this
 * queue is per-chunk (`session:<id>:chunk:<index>` — see ADR §3.1), which
 * dedups redelivery of the *same* chunk but does nothing to stop two
 * *different* chunks of the same session from running concurrently on two
 * pods and racing each other's `game_sessions`/`chunks` writes (lost
 * updates on the JSONB `logs` array, `current_scene` regressed by a slower
 * writer finishing after a faster one, etc).
 *
 * This does not need to be a strict FIFO: `chunk-processor.ts`'s
 * `setScene`/`setCurrentImage` already guard against an out-of-order write
 * rewinding live state (the "historical retry" mechanism, pre-existing —
 * see their doc comments), which is enough because chunk-processor's own
 * SessionManager instance state (chunkOrder-relative context) is re-read
 * fresh per job. What mutual exclusion prevents is two writers touching the
 * *same* row at the *same* time; it does not need to also order them.
 *
 * Returns `undefined` without running `fn` if the lock is already held
 * (another chunk of this session is mid-processing on some pod) — the
 * caller should let pg-boss retry the job rather than block a worker slot.
 * `client` must be a dedicated connection (not a `pool.query()` call),
 * since advisory locks are session-scoped to the physical connection that
 * took them.
 */
/**
 * Distinguishes "the lock wasn't acquired" from "fn() ran and returned
 * undefined" — returning `T | undefined` directly from `withSessionLock`
 * makes those indistinguishable to any caller whose `fn` resolves to
 * `undefined` (e.g. chunk-process-job.ts's `processChunk()`, which returns
 * `Promise<void>`), so every successful run was misread as "lock held by
 * someone else" and retried.
 */
export const LOCK_NOT_ACQUIRED = Symbol("session-lock-not-acquired");

export async function withSessionLock<T>(pool: pg.Pool, sessionDbId: number, fn: () => Promise<T>): Promise<T | typeof LOCK_NOT_ACQUIRED> {
  const client = await pool.connect();
  try {
    const { rows } = await client.query<{ locked: boolean }>("SELECT pg_try_advisory_lock($1, $2) AS locked", [CHUNK_SESSION_LOCK_CLASSID, sessionDbId]);
    if (!rows[0].locked) return LOCK_NOT_ACQUIRED;
    try {
      return await fn();
    } finally {
      await client.query("SELECT pg_advisory_unlock($1, $2)", [CHUNK_SESSION_LOCK_CLASSID, sessionDbId]);
    }
  } finally {
    client.release();
  }
}
