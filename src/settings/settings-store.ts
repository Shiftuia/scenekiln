import { readFile } from "node:fs/promises";
import path from "node:path";
import type pg from "pg";
import type { GlobalSettings } from "../types.js";
import { notify } from "../events/notify.js";

const REQUIRED_MODEL_KEYS = ["analystModel", "promptWriterModel", "openrouterModel", "transcriptionModel", "imageModel"] as const;

/** Fall-back-to-analyst/env fields: empty string clears the override rather than being rejected. */
const OPTIONAL_MODEL_KEYS = ["factExtractionModel", "storyModel", "graphQaModel", "visualCardModel"] as const;

/** Test-mode-only overrides (src/settings/model-resolver.ts): empty clears back to the production model for that category. */
const TEST_MODEL_KEYS = [
  "testSttModel",
  "testAnalystModel",
  "testPromptWriterModel",
  "testFactExtractionModel",
  "testStoryModel",
  "testGraphQaModel",
  "testImageModel",
  "testVisualCardModel",
] as const;

/**
 * Back-compat: older settings.json / API clients only know `openrouterModel`
 * (the single scene-analysis model before the analyst/prompt-writer split).
 * Resolve: explicit analystModel wins; else openrouterModel seeds it; and
 * openrouterModel always mirrors analystModel afterwards so old readers
 * keep seeing a sensible value.
 */
export function reconcileModelAliases(settings: GlobalSettings): GlobalSettings {
  const analyst = settings.analystModel?.trim() || settings.openrouterModel?.trim();
  return { ...settings, analystModel: analyst, openrouterModel: analyst };
}

/** Thrown by update() when a testMode flip is attempted while a session is active — the server maps this to a 409. */
export class TestModeLockedError extends Error {
  constructor() {
    super("Test mode cannot be changed while a session is recording or paused. Stop the session first.");
  }
}

/**
 * App-wide settings (model ids, chunk/generation pacing, test mode),
 * persisted to the single-row `app_settings` table (ADR 0001 §4.4) and
 * editable from the admin panel without a server restart. Every pod caches
 * `get()` in memory and refreshes it from DB on `settings.changed` NOTIFY
 * (see index.ts's EventBus wiring) plus a 60s poll as a belt-and-braces
 * fallback — a write on pod A is picked up by pod B without a restart.
 * Seeded from env-derived defaults (config.ts) or a legacy `data/settings.json`
 * the first time the row doesn't exist yet; the file is never read again
 * once the row is created (ADR: "imported once").
 */
export class SettingsStore {
  private settings: GlobalSettings;

  private constructor(
    private readonly pool: pg.Pool,
    initial: GlobalSettings,
    /** ADR 0001 §5: stamped on the settings.changed NOTIFY so a pod ignores its own write — same pattern as SessionManager/CampaignManager. */
    private readonly podId?: string,
  ) {
    this.settings = initial;
  }

  static async load(pool: pg.Pool, dataDir: string, defaults: GlobalSettings, podId?: string): Promise<SettingsStore> {
    const seeded = reconcileModelAliases(defaults);
    const existing = await pool.query<{ data: Partial<GlobalSettings> }>("SELECT data FROM app_settings WHERE id = 1");
    if (existing.rowCount && existing.rowCount > 0) {
      let data = existing.rows[0].data;
      if (!data.graphDisabledAdr0003) data = { ...data, knowledgeGraphEnabled: false, graphDisabledAdr0003: true };
      if (!data.journeyDisabled20261009) data = { ...data, journeyEnabled: false, journeyDisabled20261009: true };
      if (!existing.rows[0].data.graphDisabledAdr0003 || !existing.rows[0].data.journeyDisabled20261009) {
        await pool.query("UPDATE app_settings SET data = $1, updated_at = now() WHERE id = 1", [JSON.stringify(reconcileModelAliases({ ...seeded, ...data }))]);
      }
      return new SettingsStore(pool, reconcileModelAliases({ ...seeded, ...data }), podId);
    }

    // No row yet: one-time import of a legacy data/settings.json if present,
    // else fall back to env defaults. Guarded by ON CONFLICT DO NOTHING so
    // two pods racing to seed this on first boot don't both win — whichever
    // wrote first is re-read below, so every pod converges on one row.
    let stored: Partial<GlobalSettings> | undefined;
    try {
      const raw = await readFile(path.join(dataDir, "settings.json"), "utf-8");
      stored = JSON.parse(raw) as Partial<GlobalSettings>;
      if (stored.openrouterModel && !stored.analystModel) stored.analystModel = stored.openrouterModel;
    } catch {
      // No legacy file (or unreadable) — fall back to env defaults.
    }
    let imported = reconcileModelAliases({ ...seeded, ...stored });
    if (!imported.graphDisabledAdr0003) {
      imported = { ...imported, knowledgeGraphEnabled: false, graphDisabledAdr0003: true };
    }
    if (!imported.journeyDisabled20261009) imported = { ...imported, journeyEnabled: false, journeyDisabled20261009: true };
    await pool.query("INSERT INTO app_settings (id, data) VALUES (1, $1) ON CONFLICT (id) DO NOTHING", [JSON.stringify(imported)]);
    const settled = await pool.query<{ data: Partial<GlobalSettings> }>("SELECT data FROM app_settings WHERE id = 1");
    let settledData = settled.rows[0].data;
    if (!settledData.graphDisabledAdr0003) {
      settledData = { ...settledData, knowledgeGraphEnabled: false, graphDisabledAdr0003: true };
    }
    if (!settledData.journeyDisabled20261009) settledData = { ...settledData, journeyEnabled: false, journeyDisabled20261009: true };
    if (!settled.rows[0].data.graphDisabledAdr0003 || !settled.rows[0].data.journeyDisabled20261009) {
      await pool.query("UPDATE app_settings SET data = $1, updated_at = now() WHERE id = 1", [JSON.stringify(reconcileModelAliases({ ...seeded, ...settledData }))]);
    }
    return new SettingsStore(pool, reconcileModelAliases({ ...seeded, ...settledData }), podId);
  }

  get(): GlobalSettings {
    return this.settings;
  }

  /** Re-reads the row from DB into the local cache — called on settings.changed NOTIFY and by a periodic poll (see index.ts). */
  async refresh(): Promise<void> {
    const res = await this.pool.query<{ data: Partial<GlobalSettings> }>("SELECT data FROM app_settings WHERE id = 1");
    if (res.rows[0]) this.settings = reconcileModelAliases({ ...this.settings, ...res.rows[0].data });
  }

  /**
   * `isSessionActive`: caller-supplied check (RecordingController.busy-style)
   * so this store stays independent of SessionManager. Only consulted when
   * the patch actually tries to flip testMode — every other field mutates
   * mid-session as before (task 4: "toggle without restart, but not
   * mid-session" applies to testMode specifically, not the whole settings form).
   */
  async update(patch: Partial<GlobalSettings>, isSessionActive?: () => boolean): Promise<GlobalSettings> {
    const next: GlobalSettings = { ...this.settings };

    if (patch.testMode !== undefined && patch.testMode !== this.settings.testMode) {
      if (isSessionActive?.()) throw new TestModeLockedError();
      next.testMode = patch.testMode;
    }

    if (patch.imageMotionEnabled !== undefined) {
      next.imageMotionEnabled = patch.imageMotionEnabled;
    }

    for (const key of REQUIRED_MODEL_KEYS) {
      const value = patch[key];
      if (value === undefined) continue;
      const trimmed = value.trim();
      if (!trimmed) throw new Error(`${key} cannot be empty`);
      next[key] = trimmed;
    }
    for (const key of [...OPTIONAL_MODEL_KEYS, ...TEST_MODEL_KEYS]) {
      const value = patch[key];
      if (value === undefined) continue;
      const trimmed = value.trim();
      next[key] = trimmed || undefined;
    }
    // A client that only sends the legacy key still changes the analyst model.
    if (patch.openrouterModel !== undefined && patch.analystModel === undefined) {
      next.analystModel = next.openrouterModel;
    }

    if (patch.audioChunkDurationSeconds !== undefined) {
      const seconds = Number(patch.audioChunkDurationSeconds);
      const rounded = Math.round(seconds);
      // F12: any positive number used to pass before rounding (e.g. 0.1 -> 0),
      // which then made browser recording fall back to a 600s default while
      // the session could report a zero denominator elsewhere. Enforce a
      // documented sensible range on the rounded integer instead: too short
      // creates excessive per-chunk requests, too long makes recording feel
      // unresponsive and risks an oversized single upload.
      const MIN_SECONDS = 15;
      const MAX_SECONDS = 3600;
      if (!Number.isFinite(seconds) || rounded < MIN_SECONDS || rounded > MAX_SECONDS) {
        throw new Error(`audioChunkDurationSeconds must be an integer between ${MIN_SECONDS} and ${MAX_SECONDS} seconds`);
      }
      next.audioChunkDurationSeconds = rounded;
    }

    if (patch.maxMinutesWithoutImage !== undefined) {
      const minutes = Number(patch.maxMinutesWithoutImage);
      const rounded = Math.round(minutes);
      // Below ~5 minutes the rule would fire on nearly every chunk (chunks are
      // 10 minutes by default); above a few hours it is effectively off.
      const MIN_MINUTES = 5;
      const MAX_MINUTES = 240;
      if (!Number.isFinite(minutes) || rounded < MIN_MINUTES || rounded > MAX_MINUTES) {
        throw new Error(`maxMinutesWithoutImage must be an integer between ${MIN_MINUTES} and ${MAX_MINUTES} minutes`);
      }
      next.maxMinutesWithoutImage = rounded;
    }

    if (patch.minChunkSeconds !== undefined) {
      const seconds = Number(patch.minChunkSeconds);
      const rounded = Math.round(seconds);
      // 0 disables the length/silence pre-check; anything above ~2 minutes
      // would start eating real (if quiet) table time.
      const MIN = 0;
      const MAX = 120;
      if (!Number.isFinite(seconds) || rounded < MIN || rounded > MAX) {
        throw new Error(`minChunkSeconds must be an integer between ${MIN} and ${MAX} seconds (0 disables the guard)`);
      }
      next.minChunkSeconds = rounded;
    }

    if (patch.previousTranscriptTailEnabled !== undefined) {
      next.previousTranscriptTailEnabled = patch.previousTranscriptTailEnabled;
    }

    if (patch.previousTranscriptTailChars !== undefined) {
      const chars = Number(patch.previousTranscriptTailChars);
      const rounded = Math.round(chars);
      // Below ~200 chars the tail is too short to carry a useful sentence;
      // above ~6000 it starts meaningfully inflating every analyst/story call.
      const MIN = 200;
      const MAX = 6000;
      if (!Number.isFinite(chars) || rounded < MIN || rounded > MAX) {
        throw new Error(`previousTranscriptTailChars must be an integer between ${MIN} and ${MAX} characters`);
      }
      next.previousTranscriptTailChars = rounded;
    }

    if (patch.rollcallMinCoverage !== undefined) {
      const cov = Number(patch.rollcallMinCoverage);
      const MIN = 0.05;
      const MAX = 1.0;
      if (!Number.isFinite(cov) || cov < MIN || cov > MAX) {
        throw new Error(`rollcallMinCoverage must be a number between ${MIN} and ${MAX}`);
      }
      next.rollcallMinCoverage = cov;
    }

    if (patch.rollcallMaxExtraSpeakers !== undefined) {
      const extra = Number(patch.rollcallMaxExtraSpeakers);
      const rounded = Math.round(extra);
      const MIN = 0;
      const MAX = 10;
      if (!Number.isFinite(extra) || rounded < MIN || rounded > MAX) {
        throw new Error(`rollcallMaxExtraSpeakers must be an integer between ${MIN} and ${MAX}`);
      }
      next.rollcallMaxExtraSpeakers = rounded;
    }

    if (patch.rollcallConsecutiveFailuresBanner !== undefined) {
      const banner = Number(patch.rollcallConsecutiveFailuresBanner);
      const rounded = Math.round(banner);
      const MIN = 1;
      const MAX = 20;
      if (!Number.isFinite(banner) || rounded < MIN || rounded > MAX) {
        throw new Error(`rollcallConsecutiveFailuresBanner must be an integer between ${MIN} and ${MAX}`);
      }
      next.rollcallConsecutiveFailuresBanner = rounded;
    }

    if (patch.exportIncludeImages !== undefined) {
      next.exportIncludeImages = patch.exportIncludeImages;
    }
    if (patch.focalCapEnabled !== undefined) {
      next.focalCapEnabled = patch.focalCapEnabled;
    }

    if (patch.focalCapMax !== undefined) {
      const max = Number(patch.focalCapMax);
      const rounded = Math.round(max);
      const MIN = 2;
      const MAX = 4;
      if (!Number.isFinite(max) || rounded < MIN || rounded > MAX) {
        throw new Error(`focalCapMax must be an integer between ${MIN} and ${MAX}`);
      }
      next.focalCapMax = rounded;
    }

    if (patch.knowledgeGraphEnabled !== undefined) {
      next.knowledgeGraphEnabled = patch.knowledgeGraphEnabled;
    }
    if (patch.journeyEnabled !== undefined) next.journeyEnabled = patch.journeyEnabled;

    if (patch.knowledgeCardsEnabled !== undefined) {
      next.knowledgeCardsEnabled = patch.knowledgeCardsEnabled;
    }

    if (patch.knowledgeNotesEnabled !== undefined) {
      next.knowledgeNotesEnabled = patch.knowledgeNotesEnabled;
    }

    this.settings = reconcileModelAliases(next);
    await this.persist();
    return this.settings;
  }

  private async persist(): Promise<void> {
    await this.pool.query("UPDATE app_settings SET data = $1, updated_at = now() WHERE id = 1", [JSON.stringify(this.settings)]);
    await notify(this.pool, { type: "settings.changed", originPodId: this.podId ?? "" });
  }
}
