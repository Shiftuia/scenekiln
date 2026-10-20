import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type pg from "pg";
import { testPool } from "../testing/test-db.js";
import { SettingsStore, TestModeLockedError } from "./settings-store.js";

const DEFAULTS = {
  openrouterModel: "model-a",
  analystModel: "model-a",
  promptWriterModel: "writer-a",
  transcriptionModel: "stt-a",
  imageModel: "img-a",
  audioChunkDurationSeconds: 600,
  testMode: false,
};

async function withTempDataDir(fn: (dir: string, pool: pg.Pool) => Promise<void>) {
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-settings-"));
  const pool = await testPool();
  try {
    await fn(dir, pool);
  } finally {
    await rm(dir, { recursive: true, force: true });
    // app_settings is a singleton row (id=1) shared by the whole per-file test
    // DB — clear it so the next test in this file gets a fresh load() import.
    await pool.query("DELETE FROM app_settings WHERE id = 1");
  }
}

// F12: chunk-duration validation must reject misleading/impractical values
// instead of accepting anything positive (e.g. 0.1s rounding to 0, or
// unreasonably huge intervals), and must enforce the range on the rounded
// integer, not the raw input.
test("F12: audioChunkDurationSeconds is validated against a sensible range, not just positivity", async () => {
  await withTempDataDir(async (dir, pool) => {
    const store = await SettingsStore.load(pool, dir, DEFAULTS);

    await assert.rejects(store.update({ audioChunkDurationSeconds: 0.1 }), /between 15 and 3600/);
    await assert.rejects(store.update({ audioChunkDurationSeconds: 5 }), /between 15 and 3600/);
    await assert.rejects(store.update({ audioChunkDurationSeconds: 5000 }), /between 15 and 3600/);
    await assert.rejects(store.update({ audioChunkDurationSeconds: -10 }), /between 15 and 3600/);
    await assert.rejects(store.update({ audioChunkDurationSeconds: Number.NaN }), /between 15 and 3600/);

    const updated = await store.update({ audioChunkDurationSeconds: 45.4 });
    assert.equal(updated.audioChunkDurationSeconds, 45);

    // Boundaries are inclusive.
    assert.equal((await store.update({ audioChunkDurationSeconds: 15 })).audioChunkDurationSeconds, 15);
    assert.equal((await store.update({ audioChunkDurationSeconds: 3600 })).audioChunkDurationSeconds, 3600);

    // A rejected update must not have mutated the persisted settings.
    assert.equal(store.get().audioChunkDurationSeconds, 3600);
  });
});

test("model fields still reject empty strings and trim whitespace", async () => {
  await withTempDataDir(async (dir, pool) => {
    const store = await SettingsStore.load(pool, dir, DEFAULTS);
    await assert.rejects(store.update({ openrouterModel: "   " }), /cannot be empty/);
    const updated = await store.update({ openrouterModel: "  new-model  " });
    assert.equal(updated.openrouterModel, "new-model");
  });
});

test("a pre-split settings.json migrates openrouterModel into analystModel and keeps promptWriterModel default", async () => {
  await withTempDataDir(async (dir, pool) => {
    await writeFile(path.join(dir, "settings.json"), JSON.stringify({ openrouterModel: "stored-old", transcriptionModel: "stt-x", imageModel: "img-x", audioChunkDurationSeconds: 300 }));
    const store = await SettingsStore.load(pool, dir, DEFAULTS);
    const s = store.get();
    assert.equal(s.analystModel, "stored-old");
    assert.equal(s.openrouterModel, "stored-old");
    assert.equal(s.promptWriterModel, "writer-a");
    assert.equal(s.transcriptionModel, "stt-x");
    // The DB row (not the file) now carries both keys.
    const persisted = (await pool.query<{ data: Record<string, unknown> }>("SELECT data FROM app_settings WHERE id = 1")).rows[0].data;
    assert.equal(persisted.analystModel, "stored-old");
    assert.equal(persisted.promptWriterModel, "writer-a");
  });
});

test("analystModel and openrouterModel stay mirrored through updates from new and legacy clients", async () => {
  await withTempDataDir(async (dir, pool) => {
    const store = await SettingsStore.load(pool, dir, DEFAULTS);
    let s = await store.update({ analystModel: "analyst-2" });
    assert.equal(s.analystModel, "analyst-2");
    assert.equal(s.openrouterModel, "analyst-2");
    s = await store.update({ openrouterModel: "legacy-3" });
    assert.equal(s.analystModel, "legacy-3");
    s = await store.update({ promptWriterModel: " writer-2 " });
    assert.equal(s.promptWriterModel, "writer-2");
    assert.equal(s.analystModel, "legacy-3");
    await assert.rejects(store.update({ promptWriterModel: "" }), /cannot be empty/);
  });
});

test("maxMinutesWithoutImage: absent in an old settings.json falls back to the default, is validated on update and persisted", async () => {
  await withTempDataDir(async (dir, pool) => {
    await writeFile(path.join(dir, "settings.json"), JSON.stringify(DEFAULTS));
    const store = await SettingsStore.load(pool, dir, { ...DEFAULTS, maxMinutesWithoutImage: 25 });
    assert.equal(store.get().maxMinutesWithoutImage, 25);
    const s = await store.update({ maxMinutesWithoutImage: 40.4 });
    assert.equal(s.maxMinutesWithoutImage, 40);
    await assert.rejects(store.update({ maxMinutesWithoutImage: 2 }), /between 5 and 240/);
    await assert.rejects(store.update({ maxMinutesWithoutImage: Number.NaN }), /between 5 and 240/);
    const persisted = (await pool.query<{ data: Record<string, unknown> }>("SELECT data FROM app_settings WHERE id = 1")).rows[0].data;
    assert.equal(persisted.maxMinutesWithoutImage, 40);
  });
});

test("minChunkSeconds: absent in an old settings.json falls back to the default, is validated on update and persisted", async () => {
  await withTempDataDir(async (dir, pool) => {
    await writeFile(path.join(dir, "settings.json"), JSON.stringify(DEFAULTS));
    const store = await SettingsStore.load(pool, dir, { ...DEFAULTS, minChunkSeconds: 8 });
    assert.equal(store.get().minChunkSeconds, 8);
    const s = await store.update({ minChunkSeconds: 12.3 });
    assert.equal(s.minChunkSeconds, 12);
    await assert.rejects(store.update({ minChunkSeconds: -1 }), /between 0 and 120/);
    await assert.rejects(store.update({ minChunkSeconds: 500 }), /between 0 and 120/);
    await assert.rejects(store.update({ minChunkSeconds: Number.NaN }), /between 0 and 120/);
    assert.equal((await store.update({ minChunkSeconds: 0 })).minChunkSeconds, 0);
    await store.update({ minChunkSeconds: 12 });
    const persisted = (await pool.query<{ data: Record<string, unknown> }>("SELECT data FROM app_settings WHERE id = 1")).rows[0].data;
    assert.equal(persisted.minChunkSeconds, 12);
  });
});

test("focalCapEnabled/focalCapMax: default false/unset, boolean round-trips, focalCapMax validated 2-4", async () => {
  await withTempDataDir(async (dir, pool) => {
    const store = await SettingsStore.load(pool, dir, DEFAULTS);
    assert.equal(store.get().focalCapEnabled, undefined);
    assert.equal(store.get().focalCapMax, undefined);

    const enabled = await store.update({ focalCapEnabled: true });
    assert.equal(enabled.focalCapEnabled, true);

    await assert.rejects(store.update({ focalCapMax: 1 }), /between 2 and 4/);
    await assert.rejects(store.update({ focalCapMax: 5 }), /between 2 and 4/);
    await assert.rejects(store.update({ focalCapMax: Number.NaN }), /between 2 and 4/);

    const maxed = await store.update({ focalCapMax: 3.4 });
    assert.equal(maxed.focalCapMax, 3);
    assert.equal((await store.update({ focalCapMax: 2 })).focalCapMax, 2);
    assert.equal((await store.update({ focalCapMax: 4 })).focalCapMax, 4);

    const disabled = await store.update({ focalCapEnabled: false });
    assert.equal(disabled.focalCapEnabled, false);
  });
});

test("exportIncludeImages defaults off on existing installs, migrates the row, and persists an explicit opt-in", async () => {
  await withTempDataDir(async (dir, pool) => {
    const defaults = { ...DEFAULTS, exportIncludeImages: false };
    const store = await SettingsStore.load(pool, dir, DEFAULTS);
    assert.equal(store.get().exportIncludeImages, undefined);
    const migration = await readFile(path.resolve("migrations/0052_export_include_images.sql"), "utf8");
    await pool.query(migration);
    const migrated = (await pool.query<{ data: Record<string, unknown> }>("SELECT data FROM app_settings WHERE id = 1")).rows[0].data;
    assert.equal(migrated.exportIncludeImages, false);
    const reloaded = await SettingsStore.load(pool, dir, defaults);
    assert.equal(reloaded.get().exportIncludeImages, false);
    assert.equal((await reloaded.update({ exportIncludeImages: true })).exportIncludeImages, true);
    assert.equal((await SettingsStore.load(pool, dir, defaults)).get().exportIncludeImages, true);
    assert.equal((await reloaded.update({ exportIncludeImages: false })).exportIncludeImages, false);
  });
});

test("testMode toggle is rejected with TestModeLockedError while a session is active, but every other field still updates mid-session", async () => {
  await withTempDataDir(async (dir, pool) => {
    const store = await SettingsStore.load(pool, dir, DEFAULTS);
    let sessionActive = true;
    await assert.rejects(store.update({ testMode: true }, () => sessionActive), TestModeLockedError);
    assert.equal(store.get().testMode, false);
    // Non-testMode fields are unaffected by the active-session guard.
    const s = await store.update({ analystModel: "mid-session-model" }, () => sessionActive);
    assert.equal(s.analystModel, "mid-session-model");

    sessionActive = false;
    const enabled = await store.update({ testMode: true }, () => sessionActive);
    assert.equal(enabled.testMode, true);
    // Setting it to the same value it already holds is not a "change" and is never blocked.
    sessionActive = true;
    const unchanged = await store.update({ testMode: true }, () => sessionActive);
    assert.equal(unchanged.testMode, true);
  });
});

test("testMode persists across a fresh SettingsStore.load (simulated restart/second pod) and test-model overrides round-trip, including clearing one back to empty", async () => {
  await withTempDataDir(async (dir, pool) => {
    const store = await SettingsStore.load(pool, dir, DEFAULTS);
    await store.update({ testMode: true, testAnalystModel: "cheap-model" });

    const reloaded = await SettingsStore.load(pool, dir, DEFAULTS);
    assert.equal(reloaded.get().testMode, true);
    assert.equal(reloaded.get().testAnalystModel, "cheap-model");

    const cleared = await reloaded.update({ testAnalystModel: "" });
    assert.equal(cleared.testAnalystModel, undefined);
  });
});

test("update() notifies the shared events channel so another pod's SettingsStore can refresh()", async () => {
  await withTempDataDir(async (dir, pool) => {
    const store = await SettingsStore.load(pool, dir, DEFAULTS, "pod-a");
    const other = await SettingsStore.load(pool, dir, DEFAULTS, "pod-b");
    await store.update({ analystModel: "cross-pod-model" });

    assert.notEqual(other.get().analystModel, "cross-pod-model", "the other pod's cache is untouched until it refreshes");
    await other.refresh();
    assert.equal(other.get().analystModel, "cross-pod-model");
  });
});

/**
 * F6/M19 (code review mutate.log): mutation-tested survivor —
 * dropping `ON CONFLICT (id) DO NOTHING` from the first-boot import INSERT
 * would let a second pod's concurrent load() throw a duplicate-key error
 * (id=1 is the primary key) instead of converging cleanly on one row. The
 * existence-check SELECT is faked as "no row yet" for both pods so their
 * INSERTs actually land on Postgres concurrently — a plain Promise.all of
 * two real load() calls isn't reliable (one pod's full round trip can
 * finish before the other even starts).
 */
test("F6/M19: two pods racing load() on first boot (no app_settings row yet) converge on exactly one imported row, not whichever wrote last", async () => {
  await withTempDataDir(async (dir, pool) => {
    await writeFile(path.join(dir, "settings.json"), JSON.stringify({ openrouterModel: "race-model", transcriptionModel: "stt-race", imageModel: "img-race", audioChunkDurationSeconds: 300 }));

    let fakedCount = 0;
    const racingPool = {
      query: async (sql: string, params?: unknown[]) => {
        // Fake "no row yet" only for the first call per pod (the existence
        // check at the top of load()) — the settled re-read after INSERT
        // must see the real, now-committed row.
        if (/^SELECT data FROM app_settings/.test(sql) && fakedCount < 2) {
          fakedCount++;
          return { rowCount: 0, rows: [] };
        }
        return pool.query(sql, params);
      },
    } as pg.Pool;

    const [storeA, storeB] = await Promise.all([
      SettingsStore.load(racingPool, dir, DEFAULTS, "pod-a"),
      SettingsStore.load(racingPool, dir, DEFAULTS, "pod-b"),
    ]);

    const rows = await pool.query("SELECT data FROM app_settings WHERE id = 1");
    assert.equal(rows.rowCount, 1, "exactly one app_settings row must exist after both pods race to import");
    // Both pods must have converged on the same persisted data, whichever won the race.
    assert.deepEqual(storeA.get().analystModel, storeB.get().analystModel);
    assert.deepEqual(storeA.get().transcriptionModel, storeB.get().transcriptionModel);
    assert.equal(storeA.get().analystModel, "race-model");
  });
});

test("ADR 0003: legacy settings with knowledgeGraphEnabled=true migrates to false + marker once; subsequent load preserves manual re-enable", async () => {
  await withTempDataDir(async (dir, pool) => {
    // 1. Old settings.json has knowledgeGraphEnabled: true and no marker
    await writeFile(
      path.join(dir, "settings.json"),
      JSON.stringify({ ...DEFAULTS, knowledgeGraphEnabled: true }),
    );

    // First start: should migrate knowledgeGraphEnabled to false and write the marker
    const store = await SettingsStore.load(pool, dir, DEFAULTS);
    assert.equal(store.get().knowledgeGraphEnabled, false);
    assert.equal(store.get().graphDisabledAdr0003, true);

    const persisted = (await pool.query<{ data: Record<string, unknown> }>("SELECT data FROM app_settings WHERE id = 1")).rows[0].data;
    assert.equal(persisted.knowledgeGraphEnabled, false);
    assert.equal(persisted.graphDisabledAdr0003, true);

    // GM turns it back on by hand
    await store.update({ knowledgeGraphEnabled: true });
    assert.equal(store.get().knowledgeGraphEnabled, true);

    // Second start: marker is present, so knowledgeGraphEnabled stays true
    const reloaded = await SettingsStore.load(pool, dir, DEFAULTS);
    assert.equal(reloaded.get().knowledgeGraphEnabled, true);
    assert.equal(reloaded.get().graphDisabledAdr0003, true);
  });
});

test("ADR 0003: existing DB row without marker migrates to knowledgeGraphEnabled=false + marker once", async () => {
  await withTempDataDir(async (dir, pool) => {
    // Existing DB row without marker
    await pool.query("INSERT INTO app_settings (id, data) VALUES (1, $1)", [
      JSON.stringify({ ...DEFAULTS, knowledgeGraphEnabled: true }),
    ]);

    const store = await SettingsStore.load(pool, dir, DEFAULTS);
    assert.equal(store.get().knowledgeGraphEnabled, false);
    assert.equal(store.get().graphDisabledAdr0003, true);

    // Re-enable and reload: stays true
    await store.update({ knowledgeGraphEnabled: true });
    const reloaded = await SettingsStore.load(pool, dir, DEFAULTS);
    assert.equal(reloaded.get().knowledgeGraphEnabled, true);
    assert.equal(reloaded.get().graphDisabledAdr0003, true);
  });
});

test("Journey settings migration disables existing rows once and preserves manual re-enable", async () => {
  await withTempDataDir(async (dir, pool) => {
    await pool.query("INSERT INTO app_settings (id, data) VALUES (1, $1)", [JSON.stringify({ ...DEFAULTS, graphDisabledAdr0003: true, journeyEnabled: true })]);
    const store = await SettingsStore.load(pool, dir, DEFAULTS);
    assert.equal(store.get().journeyEnabled, false);
    assert.equal(store.get().journeyDisabled20261009, true);
    await store.update({ journeyEnabled: true, journeyDisabled20261009: false });
    const reloaded = await SettingsStore.load(pool, dir, DEFAULTS);
    assert.equal(reloaded.get().journeyEnabled, true);
    assert.equal(reloaded.get().journeyDisabled20261009, true);
  });
});

test("Journey legacy settings import disables once", async () => {
  await withTempDataDir(async (dir, pool) => {
    await writeFile(path.join(dir, "settings.json"), JSON.stringify({ ...DEFAULTS, journeyEnabled: true }));
    const store = await SettingsStore.load(pool, dir, DEFAULTS);
    assert.equal(store.get().journeyEnabled, false);
    assert.equal(store.get().journeyDisabled20261009, true);
    await store.update({ journeyEnabled: true });
    assert.equal((await SettingsStore.load(pool, dir, DEFAULTS)).get().journeyEnabled, true);
  });
});

test("ADR 0003: SettingsStore.update ignores graphDisabledAdr0003 so migration marker cannot be mutated via update", async () => {
  await withTempDataDir(async (dir, pool) => {
    const store = await SettingsStore.load(pool, dir, DEFAULTS);
    assert.equal(store.get().graphDisabledAdr0003, true);

    await store.update({ graphDisabledAdr0003: false } as any);
    assert.equal(store.get().graphDisabledAdr0003, true);

    const reloaded = await SettingsStore.load(pool, dir, DEFAULTS);
    assert.equal(reloaded.get().graphDisabledAdr0003, true);
  });
});
