import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type pg from "pg";

/**
 * Idempotent migration runner: applies migrations/*.sql in filename order,
 * tracked in schema_migrations, skipping ones already applied. Each file
 * runs in its own transaction. ~15 lines of actual logic per the design doc
 * (§9/§7 card 1) — no migration framework dependency for this.
 *
 * Wrapped in a session-level advisory lock so concurrent callers against a
 * fresh database (e.g. node's test runner spawning one process per test
 * file, all racing to migrate the same empty test DB) serialize instead of
 * colliding on CREATE TABLE/CREATE INDEX. Cheap no-op once already applied.
 */
export async function runMigrations(pool: pg.Pool, migrationsDir: string): Promise<string[]> {
  const lockClient = await pool.connect();
  try {
    await lockClient.query("SELECT pg_advisory_lock(727391)");
    await lockClient.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
    const applied = new Set((await lockClient.query<{ version: string }>("SELECT version FROM schema_migrations")).rows.map((r) => r.version));
    const files = (await readdir(migrationsDir)).filter((f) => f.endsWith(".sql")).sort();
    const newlyApplied: string[] = [];
    for (const file of files) {
      if (applied.has(file)) continue;
      const sql = await readFile(path.join(migrationsDir, file), "utf8");
      try {
        await lockClient.query("BEGIN");
        await lockClient.query(sql);
        await lockClient.query("INSERT INTO schema_migrations (version) VALUES ($1)", [file]);
        await lockClient.query("COMMIT");
        newlyApplied.push(file);
      } catch (err) {
        await lockClient.query("ROLLBACK");
        throw new Error(`Migration ${file} failed: ${(err as Error).message}`, { cause: err });
      }
    }
    return newlyApplied;
  } finally {
    await lockClient.query("SELECT pg_advisory_unlock(727391)");
    lockClient.release();
  }
}
