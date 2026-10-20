import pg from "pg";
import { randomUUID } from "node:crypto";
import { runMigrations } from "../db/migrate.js";
import { config } from "../config.js";

const { Pool, Client } = pg;

/**
 * Every test file (node:test spawns one process per file) gets its own
 * Postgres database, cloned via `CREATE DATABASE ... TEMPLATE` from a
 * migrated template database shared across the whole run. This gives full
 * test-file isolation — no shared rows, no id/sequence collisions across
 * files — so files can run with node's default (parallel) concurrency
 * instead of `--test-concurrency=1`.
 *
 * TEST_DATABASE_URL names the *template* database, not a database tests
 * write into directly. It must point at a real Postgres reachable from the
 * host (see docker-compose.yml's `postgres` service / scripts/test-local.sh),
 * deliberately never the app's own `dnd_helper` database.
 */

// Arbitrary constant used as the pg_advisory_lock key that serializes
// template creation/migration across the many test-file processes racing
// to set it up; any process id would do, this one has no other meaning.
const TEMPLATE_SETUP_LOCK_ID = 847362910;

function adminUrlFor(dbUrl: URL): URL {
  const admin = new URL(dbUrl);
  admin.pathname = "/postgres";
  return admin;
}

/** Migrates the template database exactly once across the whole test run, guarded by an advisory lock so racing test-file processes don't step on each other creating/migrating it. */
async function ensureTemplateReady(templateUrl: URL, templateName: string): Promise<void> {
  // pg_advisory_lock/unlock are session-scoped: must run on the same
  // connection, so a dedicated Client is required here, not a Pool (which
  // could hand the unlock to a different physical connection).
  const admin = new Client({ connectionString: adminUrlFor(templateUrl).toString() });
  await admin.connect();
  try {
    await admin.query("SELECT pg_advisory_lock($1)", [TEMPLATE_SETUP_LOCK_ID]);
    try {
      const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [templateName]);
      if (exists.rowCount === 0) {
        await admin.query(`CREATE DATABASE "${templateName}"`);
        const templatePool = new Pool({ connectionString: templateUrl.toString() });
        try {
          await runMigrations(templatePool, config.migrationsDir);
        } finally {
          // Must be fully closed before any process can CREATE DATABASE ... TEMPLATE
          // from it — Postgres refuses to clone a template with open connections.
          await templatePool.end();
        }
      }
    } finally {
      await admin.query("SELECT pg_advisory_unlock($1)", [TEMPLATE_SETUP_LOCK_ID]);
    }
  } finally {
    await admin.end();
  }
}

async function createPerProcessDatabase(): Promise<pg.Pool> {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString) throw new Error("TEST_DATABASE_URL must be set");
  const templateUrl = new URL(connectionString);
  const templateName = templateUrl.pathname.slice(1);
  await ensureTemplateReady(templateUrl, templateName);

  const dbName = `${templateName}_${process.pid}_${randomUUID().slice(0, 8)}`;
  const adminUrl = adminUrlFor(templateUrl);
  const admin = new Pool({ connectionString: adminUrl.toString() });
  try {
    await admin.query(`CREATE DATABASE "${dbName}" TEMPLATE "${templateName}"`);
  } finally {
    await admin.end();
  }

  const dbUrl = new URL(templateUrl);
  dbUrl.pathname = `/${dbName}`;
  // allowExitOnIdle unrefs idle clients (and their idleTimeoutMillis reap
  // timer) so a finished test file's process can exit immediately. Without it
  // every DB-backed file lingered for pg's default 10 s idle timeout before
  // the event loop could drain — and therefore before the beforeExit teardown
  // below could run: 533 s of the suite's 665 s serial time. The pool refs
  // checked-out clients again, so an in-flight query still holds the loop.
  const pool = new Pool({ connectionString: dbUrl.toString(), allowExitOnIdle: true });

  // node:test's after()/test.after() scope to whichever test is currently
  // running when called lazily (not the whole file), so a hook registered
  // inside the first testPool() caller would tear the pool down after just
  // that one test, breaking every later test in the file. beforeExit fires
  // once, when the process's event loop would otherwise go idle — i.e.
  // after every test in this file has finished — regardless of where or
  // when testPool() was first called.
  let cleaningUp = false;
  process.on("beforeExit", () => {
    if (cleaningUp) return;
    cleaningUp = true;
    void (async () => {
      await pool.end();
      const drop = new Pool({ connectionString: adminUrl.toString() });
      try {
        await drop.query(`DROP DATABASE IF EXISTS "${dbName}"`);
      } finally {
        await drop.end();
      }
    })();
  });

  return pool;
}

let perProcessPoolPromise: Promise<pg.Pool> | null = null;

/**
 * Bump accounts_id_seq past the current max(id). Tests that INSERT accounts
 * with an explicit id via `OVERRIDING SYSTEM VALUE` (fixed test ids in a
 * given range) must call this right after, or a later ordinary nextval()
 * insert within the same test file/database could land on that same id and
 * collide with it, since accounts.id has no ON CONFLICT there.
 */
export async function bumpAccountsSequence(pool: pg.Pool): Promise<void> {
  await pool.query("SELECT setval(pg_get_serial_sequence('accounts', 'id'), (SELECT max(id) FROM accounts))");
}

export async function testPool(): Promise<pg.Pool> {
  if (!perProcessPoolPromise) {
    perProcessPoolPromise = createPerProcessDatabase();
  }
  return perProcessPoolPromise;
}
