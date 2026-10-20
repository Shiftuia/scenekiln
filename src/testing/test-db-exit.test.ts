import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { rm, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { join } from "node:path";

/**
 * Regression guard for the 10 s per-file teardown tax: pg.Pool's default
 * `idleTimeoutMillis` reaper timer used to hold the event loop, so every
 * DB-backed test file's process lingered ~10 s after its last query — 533 s
 * of the suite's 665 s of serial time. `allowExitOnIdle` in test-db.ts fixes
 * it; this measures the real behaviour (a child process that takes a pool,
 * runs one query, then lets the loop drain) rather than trusting the option.
 */
const run = promisify(execFile);

const WORKING_DIR = process.cwd();

test("a DB-backed test process exits promptly once its work is done", async () => {
  const probe = join(WORKING_DIR, `src/testing/.exit-probe-${process.pid}.ts`);
  await writeFile(
    probe,
    `import { test } from "node:test";
import { testPool } from "./test-db.js";
const pool = await testPool();
await pool.query("SELECT 1");
test("probe", () => {});
`,
  );
  try {
    const started = Date.now();
    const { stdout } = await run(
      join(WORKING_DIR, "node_modules/.bin/tsx"),
      ["--tsconfig", join(WORKING_DIR, "public-src/tsconfig.json"), probe],
      { env: { ...process.env }, cwd: WORKING_DIR, timeout: 60_000 },
    );
    const elapsed = Date.now() - started;
    assert.match(stdout, /pass 1/, "probe must actually run a test");
    // Clone + migrate alone measure ~1 s; the old behaviour added a flat 10 s
    // idle wait on top, so 8 s separates a real regression from normal startup.
    assert.ok(elapsed < 8000, `probe process took ${elapsed} ms — the pool is keeping the event loop alive again`);
  } finally {
    await rm(probe, { force: true });
  }
});