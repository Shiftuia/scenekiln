import path from "node:path";
import type pg from "pg";
import type { ObjectStore } from "../storage/object-store.js";

export const HOST_SLOT_ID = "__host__";

export class InvalidRollcallCharacterIdError extends Error {
  readonly status = 400;
  constructor(characterId: string) {
    super(`Invalid rollcall characterId: ${characterId}`);
    this.name = "InvalidRollcallCharacterIdError";
  }
}

export class RollcallNotFoundError extends Error {
  readonly status = 404;
  constructor(message = "Source session not found in campaign") {
    super(message);
    this.name = "RollcallNotFoundError";
  }
}

export function validateRollcallCharacterId(characterId: string): void {
  if (typeof characterId !== "string" || (!/^[A-Za-z0-9_-]{1,64}$/.test(characterId) && characterId !== HOST_SLOT_ID)) {
    throw new InvalidRollcallCharacterIdError(characterId);
  }
}

export interface RollcallSampleRecord {
  characterId: string;
  storageKey: string;
  mime: string;
  durationSeconds: number;
  source: "recorded" | "reused";
  createdAt: string;
  deviceId?: string;
  deviceLabel?: string;
}

export interface SessionRollcallMeta {
  verified: "ok" | "partial" | "unverified" | "failed";
  verificationProblems?: unknown;
  deviceId?: string | null;
  deviceLabel?: string | null;
}

/**
 * DB access for rollcall_samples (migration 0043) — one row per (session,
 * character). Audio bytes go through the same ObjectStore as chunk audio
 * (src/storage/object-store.ts), never through this class directly; callers
 * pass an already-resolved local path/buffer and this class only decides
 * the storage key (`<campaignId>/sessions/<sessionId>/rollcall/<characterId>.<ext>`,
 * mirroring sessionDirs()'s own key shape) and persists the row.
 */
export class RollcallManager {
  constructor(private readonly pool: pg.Pool, private readonly objectStore: ObjectStore) {}

  private key(campaignId: string, sessionId: number, characterId: string, ext: string): string {
    validateRollcallCharacterId(characterId);
    return `${campaignId}/sessions/${sessionId}/rollcall/${characterId}.${ext}`.split(path.sep).join("/");
  }

  /** Stores one character's self-intro sample, replacing any prior sample for the same (session, character) — see migration 0043's UNIQUE constraint and doc comment on why re-recording overwrites rather than appending. */
  async saveSample(input: {
    campaignId: string;
    sessionId: number;
    characterId: string;
    audio: Buffer;
    mime: string;
    ext: string;
    durationSeconds: number;
    source?: "recorded" | "reused";
    deviceId?: string;
    deviceLabel?: string;
  }): Promise<void> {
    const storageKey = this.key(input.campaignId, input.sessionId, input.characterId, input.ext);
    await this.objectStore.putObject(storageKey, input.audio, input.mime);
    await this.pool.query(
      `INSERT INTO rollcall_samples (campaign_id, session_id, character_id, storage_key, mime, duration_seconds, source, device_id, device_label)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (session_id, character_id) DO UPDATE
         SET storage_key = EXCLUDED.storage_key, mime = EXCLUDED.mime, duration_seconds = EXCLUDED.duration_seconds,
             source = EXCLUDED.source, device_id = EXCLUDED.device_id, device_label = EXCLUDED.device_label, created_at = now()`,
      [input.campaignId, input.sessionId, input.characterId, storageKey, input.mime, input.durationSeconds, input.source ?? "recorded", input.deviceId ?? null, input.deviceLabel ?? null],
    );
    if (input.deviceId) {
      await this.pool.query(
        `UPDATE game_sessions
         SET rollcall_device_id = $1, rollcall_device_label = $2, rollcall_verified = 'unverified'
         WHERE id = $3`,
        [input.deviceId, input.deviceLabel ?? null, input.sessionId],
      );
    }
  }

  /** Every recorded sample for one session, in no particular order — the caller (speaker-attribution wiring, UI status) decides how to present "recorded / skipped". */
  async listForSession(sessionId: number): Promise<RollcallSampleRecord[]> {
    const res = await this.pool.query<{ character_id: string; storage_key: string; mime: string; duration_seconds: number; source: "recorded" | "reused"; created_at: Date; device_id: string | null; device_label: string | null }>(
      "SELECT character_id, storage_key, mime, duration_seconds, source, created_at, device_id, device_label FROM rollcall_samples WHERE session_id = $1",
      [sessionId],
    );
    return res.rows.map((r) => ({
      characterId: r.character_id,
      storageKey: r.storage_key,
      mime: r.mime,
      durationSeconds: r.duration_seconds,
      source: r.source,
      createdAt: r.created_at.toISOString(),
      deviceId: r.device_id ?? undefined,
      deviceLabel: r.device_label ?? undefined,
    }));
  }

  /** Deletes one character's sample (re-record flow removes the row before a fresh saveSample, though saveSample's own ON CONFLICT already makes this optional — kept for the "delete without immediately re-recording" UI case). */
  async deleteSample(sessionId: number, characterId: string): Promise<void> {
    validateRollcallCharacterId(characterId);
    const res = await this.pool.query<{ storage_key: string }>(
      "DELETE FROM rollcall_samples WHERE session_id = $1 AND character_id = $2 RETURNING storage_key",
      [sessionId, characterId],
    );
    if (res.rows[0]) await this.objectStore.deleteObject(res.rows[0].storage_key).catch(() => undefined);
  }

  /** Deletes every sample for a session ("Delete all" with confirmation, §1). Returns the count removed so the caller can report it. */
  async deleteAllSamples(sessionId: number): Promise<number> {
    const res = await this.pool.query<{ storage_key: string }>(
      "DELETE FROM rollcall_samples WHERE session_id = $1 RETURNING storage_key",
      [sessionId],
    );
    await Promise.all(res.rows.map((r) => this.objectStore.deleteObject(r.storage_key).catch(() => undefined)));
    return res.rows.length;
  }

  /** Gets session-level rollcall metadata (verification state and device info). */
  async getSessionRollcall(sessionId: number): Promise<SessionRollcallMeta> {
    const res = await this.pool.query<{ rollcall_verified: string | null; rollcall_verification_problems: unknown; rollcall_device_id: string | null; rollcall_device_label: string | null }>(
      "SELECT rollcall_verified, rollcall_verification_problems, rollcall_device_id, rollcall_device_label FROM game_sessions WHERE id = $1",
      [sessionId],
    );
    const row = res.rows[0];
    const verified = (row?.rollcall_verified as "ok" | "partial" | "unverified" | "failed") || "unverified";
    return {
      verified,
      verificationProblems: row?.rollcall_verification_problems ?? undefined,
      deviceId: row?.rollcall_device_id ?? null,
      deviceLabel: row?.rollcall_device_label ?? null,
    };
  }

  /** Sets session-level verification status. */
  async setSessionVerification(sessionId: number, verified: "ok" | "partial" | "unverified" | "failed", problems?: unknown): Promise<void> {
    await this.pool.query(
      "UPDATE game_sessions SET rollcall_verified = $1, rollcall_verification_problems = $2 WHERE id = $3",
      [verified, problems ? JSON.stringify(problems) : null, sessionId],
    );
  }

  /** Most recent session in this campaign with at least one rollcall sample recorded, for the "use previous rollcall" reuse offer (§2 of the card — a button, never silent). Undefined when the campaign has never recorded one. */
  async findLatestSessionWithRollcall(campaignId: string, excludingSessionId: number): Promise<number | undefined> {
    const res = await this.pool.query<{ session_id: number }>(
      `SELECT session_id FROM rollcall_samples WHERE campaign_id = $1 AND session_id != $2
       ORDER BY created_at DESC LIMIT 1`,
      [campaignId, excludingSessionId],
    );
    return res.rows[0] ? Number(res.rows[0].session_id) : undefined;
  }

  /** Same as findLatestSessionWithRollcall but includes device info for mic comparison. */
  async findLatestSessionRollcallInfo(campaignId: string, excludingSessionId: number): Promise<{ sessionId: number; deviceId?: string | null; deviceLabel?: string | null } | undefined> {
    const res = await this.pool.query<{ session_id: number; rollcall_device_id: string | null; rollcall_device_label: string | null }>(
      `SELECT rs.session_id, gs.rollcall_device_id, gs.rollcall_device_label
       FROM rollcall_samples rs
       JOIN game_sessions gs ON gs.id = rs.session_id
       WHERE rs.campaign_id = $1 AND rs.session_id != $2
       ORDER BY rs.created_at DESC LIMIT 1`,
      [campaignId, excludingSessionId],
    );
    if (!res.rows[0]) return undefined;
    return {
      sessionId: Number(res.rows[0].session_id),
      deviceId: res.rows[0].rollcall_device_id ?? null,
      deviceLabel: res.rows[0].rollcall_device_label ?? null,
    };
  }

  /** Copies every sample from one session to another (the "use previous rollcall" reuse action) — recorded as source='reused' so a later inspection can tell a genuinely fresh take from a carried-over one. Object bytes are copied via getObjectStream/putObject (both drivers support this — no cross-driver assumption). */
  async reuseFromSession(input: { campaignId: string; fromSessionId: number; toSessionId: number }): Promise<number> {
    const fromSession = await this.pool.query<{ campaign_id: string }>(
      `SELECT campaign_id FROM game_sessions WHERE id = $1 AND deleted_at IS NULL`,
      [input.fromSessionId],
    );
    if (!fromSession.rows[0] || fromSession.rows[0].campaign_id !== input.campaignId) {
      throw new RollcallNotFoundError("Source session not found in campaign");
    }
    const samples = await this.listForSession(input.fromSessionId);
    const fromMeta = await this.getSessionRollcall(input.fromSessionId);
    for (const sample of samples) {
      const ext = sample.storageKey.split(".").pop() ?? "webm";
      const newKey = this.key(input.campaignId, input.toSessionId, sample.characterId, ext);
      const stream = await this.objectStore.getObjectStream(sample.storageKey);
      await this.objectStore.putObject(newKey, stream, sample.mime);
      await this.pool.query(
        `INSERT INTO rollcall_samples (campaign_id, session_id, character_id, storage_key, mime, duration_seconds, source, device_id, device_label)
         VALUES ($1, $2, $3, $4, $5, $6, 'reused', $7, $8)
         ON CONFLICT (session_id, character_id) DO UPDATE
           SET storage_key = EXCLUDED.storage_key, mime = EXCLUDED.mime, duration_seconds = EXCLUDED.duration_seconds,
               source = 'reused', device_id = EXCLUDED.device_id, device_label = EXCLUDED.device_label, created_at = now()`,
        [input.campaignId, input.toSessionId, sample.characterId, newKey, sample.mime, sample.durationSeconds, sample.deviceId ?? null, sample.deviceLabel ?? null],
      );
    }
    if (fromMeta.deviceId) {
      await this.pool.query(
        `UPDATE game_sessions
         SET rollcall_device_id = $1, rollcall_device_label = $2, rollcall_verified = 'unverified'
         WHERE id = $3`,
        [fromMeta.deviceId, fromMeta.deviceLabel ?? null, input.toSessionId],
      );
    }
    return samples.length;
  }
}

/** Rollcall completeness against a roster — "3 of 5" style status for the yellow-triangle warning (card §3). Recording is never blocked by this; it's a UI signal only. */
export interface RollcallStatus {
  recordedCount: number;
  totalCount: number;
  /** true only when every roster character has a recorded sample — the sole condition the speaker-attribution stage checks to pick the rollcall-prefix strategy over llm-context (card §4: pick rollcall-prefix when a rollcall exists, otherwise llm-context). A partial rollcall still falls back to llm-context; its recorded samples are not fed as a partial prefix. */
  complete: boolean;
}

export function computeRollcallStatus(samples: RollcallSampleRecord[], rosterCharacterIds: string[]): RollcallStatus {
  const recorded = new Set(samples.map((s) => s.characterId));
  const recordedCount = rosterCharacterIds.filter((id) => recorded.has(id)).length;
  return { recordedCount, totalCount: rosterCharacterIds.length, complete: rosterCharacterIds.length > 0 && recordedCount === rosterCharacterIds.length };
}
