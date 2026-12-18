import { EventEmitter } from "node:events";
import { randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import type pg from "pg";
import type {
  ChunkRecord,
  ImageGenStatus,
  LogEntry,
  RecapRecord,
  SceneAnalysis,
  SessionStateSnapshot,
  SessionStatus,
  SessionSummary,
} from "../types.js";
import { normalizeSceneState } from "../llm/scene-state.js";
import { buildCarryoverText, CARRYOVER_CHUNK_COUNT } from "./carryover.js";
import { withRetry } from "../db/retry.js";
import { computeRecapEligibility } from "../recap/eligibility.js";
import { notify } from "../events/notify.js";
import type { ObjectStore } from "../storage/object-store.js";
import { withReadableFile } from "../storage/read-through.js";
import type { CampaignGraphManager } from "../facts/graph-manager.js";
import { EntityCardManager } from "../cards/card-manager.js";

const MAX_LOGS = 200;
const MAX_ERRORS = 20;

export interface SessionDirs {
  root: string;
  audio: string;
  transcripts: string;
  images: string;
  /** Recap audio output — created lazily by the recap generator on first use, not at session start (see sessionDirs()). */
  recap: string;
}

/** How long the TV has shown the same picture, as seen from one chunk's position — see SessionManager.getDrySpellContext(). */
export interface DrySpellContext {
  /** Minutes between the last chunk that produced an image and this chunk's arrival; undefined when no earlier chunk produced one. */
  minutesSinceLastImage?: number;
  /** Analysed chunks since the last image that left the screen unchanged. */
  consecutiveNoImageDecisions: number;
  /** The analyst's `reason` for up to the last 3 of those, oldest first. */
  recentNoImageReasons: string[];
}

export class SessionOperationError extends Error {
  constructor(message: string, public readonly status: number) { super(message); }
}

export function validateSessionIds(campaignId: string, id: string) {
  if (![campaignId, id].every(value => /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(value))) {
    throw new SessionOperationError("Invalid campaign or session ID", 400);
  }
}

/** Reject symlink ancestors; recursive removal must never reach another campaign. */
async function checkSessionPath(campaignsDir: string, campaignId: string, id: string) {
  validateSessionIds(campaignId, id);
  for (const file of [
    path.join(campaignsDir, campaignId),
    path.join(campaignsDir, campaignId, "sessions"),
    sessionDirs(campaignsDir, campaignId, id).root,
  ]) {
    try {
      if ((await lstat(file)).isSymbolicLink()) {
        throw new SessionOperationError("Session path cannot be a symbolic link", 400);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
}

/**
 * Audio/transcript/image bytes still live on disk under campaignsDir (see
 * ObjectStore §4 of the data-layer design — the disk driver's root IS
 * campaignsDir, so these paths double as its keys via path.relative). Only
 * the metadata (game_sessions/chunks rows) moved to Postgres; there is no
 * session.json anymore.
 */
export function sessionDirs(campaignsDir: string, campaignId: string, id: string): SessionDirs {
  const root = path.join(campaignsDir, campaignId, "sessions", id);
  return {
    root,
    audio: path.join(root, "audio"),
    transcripts: path.join(root, "transcripts"),
    images: path.join(root, "images"),
    /** Recap audio output — created lazily by the recap generator on first use, not at session start. */
    recap: path.join(root, "recap"),
  };
}

function mediaUrl(campaignId: string, sessionId: string, sub: string): string {
  return `/media/${campaignId}/sessions/${sessionId}/${sub}`;
}

/** Object-store key (relative to campaignsDir) for an absolute fs path already known to live under campaignsDir. */
export function keyFor(campaignsDir: string, absPath: string): string {
  return path.relative(campaignsDir, absPath).split(path.sep).join("/");
}

/** Inverse of keyFor: an object-store key back to the physical fs path. STORAGE_DRIVER=s3 is explicitly out of scope for the recording pipeline (see task notes) — this always assumes the disk driver's key==path-under-campaignsDir mapping. */
export function pathForKey(campaignsDir: string, key: string): string {
  return path.join(campaignsDir, key);
}

function newSessionId(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  // A short random suffix keeps ids unique even if two sessions are started
  // within the same second (e.g. a rapid double-click, or in tests).
  return `${stamp}-${randomBytes(2).toString("hex")}`;
}

/** Deterministic chunk id from its 0-based processing-order index (`chunk-001`, `chunk-002`, …) — exported for job payloads (chunk.process carries `chunkIndex`, not the derived id) and the F18 read-only inspector helpers below. */
export function chunkIdForIndex(index: number): string {
  return `chunk-${String(index + 1).padStart(3, "0")}`;
}

/** The carryover left behind by this campaign's most recently ended session, if any — used by startNew() to pre-fill a fresh session's carryoverContext (see SessionRegistry.createSession()/startNew()). */
async function findLatestCarryover(pool: pg.Pool, campaignId: string): Promise<string | undefined> {
  const res = await pool.query<{ carryover: string | null }>(
    `SELECT carryover FROM game_sessions WHERE campaign_id = $1 AND lifecycle = 'ENDED' AND carryover IS NOT NULL ORDER BY created_at DESC LIMIT 1`,
    [campaignId],
  );
  return res.rows[0]?.carryover ?? undefined;
}

interface GameSessionRow {
  id: number;
  campaign_id: string;
  slug: string;
  name: string | null;
  initial_description: string | null;
  style_preset_id: string | null;
  style_custom_text: string | null;
  language: string | null;
  chunk_duration_seconds: number;
  current_scene: SceneAnalysis["current_scene"] | null;
  last_summary: string | null;
  carryover: string | null;
  carryover_context: string | null;
  previous_image_key: string | null;
  previous_image_description: string | null;
  test_mode: boolean;
  logs: LogEntry[];
  created_at: string;
  updated_at: string;
  lifecycle: "ACTIVE" | "DISCONNECTED" | "PAUSED" | "ENDED";
  recording: boolean;
  paused_at: string | null;
  last_heartbeat_at: string | null;
  image_seed: string | null;
  recording_started_at: string | null;
  recorded_seconds: number;
}

/**
 * ADR 0001 §4.1: is any campaign session currently the live one — lifecycle
 * ACTIVE (browser connected) or DISCONNECTED (within the watchdog's grace
 * window; still the live session, just waiting for a reconnect)? Used by
 * index.ts to lazily rehydrate a SessionManager on whichever process next
 * receives a request for it (after a restart, or on a pod that never had it
 * loaded), instead of relying on it staying resident in one process's
 * memory. DISCONNECTED must rehydrate the same way ACTIVE does — otherwise
 * a chunk upload or heartbeat arriving during the disconnect grace window
 * (e.g. after a restart) would find no active session and 409 instead of
 * being accepted (see session-lifecycle card step 3).
 */
export async function findActiveSession(pool: pg.Pool, campaignId: string): Promise<{ slug: string } | undefined> {
  // F5 (code review): PAUSED is as live as ACTIVE/DISCONNECTED —
  // autoPauseForgottenRecording() parks a session there without ending it,
  // and a restart/second-pod must still be able to find and rehydrate it
  // (otherwise the next heartbeat/chunk 409s as "no active session" instead
  // of resuming the pause).
  const res = await pool.query<{ slug: string }>(
    `SELECT slug FROM game_sessions WHERE campaign_id = $1 AND lifecycle IN ('ACTIVE', 'DISCONNECTED', 'PAUSED') AND deleted_at IS NULL`,
    [campaignId],
  );
  return res.rows[0];
}

/**
 * Card "chunks after a session switch": a chunk arriving for a session id
 * that's no longer this campaign's active one (a stray browser tab that
 * missed startNew()/continueExisting() superseding it) shouldn't always
 * hard-409 — that loses up to 5 minutes of unretriable audio per the card's
 * repro. If the old session simply ENDED (superseded, stopped, or the
 * watchdog's timeout) within `windowMinutes` and isn't soft-deleted, the
 * chunk belongs there — findActiveSession's caller can go on to load it as
 * a scratch SessionManager and process it in its own (past) session rather
 * than the campaign's current one. Anything else — never existed, deleted
 * (the trash card's explicit "does not accept" requirement), or ended
 * longer ago than the window — is `gone`: the terminal 410 case, since the
 * upload can never succeed by retrying.
 */
export async function findLateChunkSession(
  pool: pg.Pool,
  campaignId: string,
  sessionId: string,
  windowMinutes: number,
): Promise<{ id: number } | "gone"> {
  const res = await pool.query<{ id: number; lifecycle: string; ended_at: string | null; deleted_at: string | null }>(
    `SELECT id, lifecycle, ended_at, deleted_at FROM game_sessions WHERE campaign_id = $1 AND slug = $2`,
    [campaignId, sessionId],
  );
  const row = res.rows[0];
  if (!row || row.deleted_at || row.lifecycle !== "ENDED" || !row.ended_at) return "gone";
  const endedMinutesAgo = (Date.now() - new Date(row.ended_at).getTime()) / 60_000;
  return endedMinutesAgo <= windowMinutes ? { id: row.id } : "gone";
}

interface ChunkRow {
  index: number;
  audio_key: string | null;
  transcript_key: string | null;
  image_key: string | null;
  status: ChunkRecord["status"];
  error: string | null;
  analysis: SceneAnalysis | null;
  skip_reason: string | null;
  composed_image_prompt: string | null;
  started_at: string;
  completed_at: string | null;
  recap_caption: string | null;
  recap_caption_language: string | null;
  recap_caption_generated_at: string | null;
  off_topic?: boolean;
  speaker_attribution?: ChunkRecord["speakerAttribution"] | null;
}

function chunkRowToRecord(campaignsDir: string, row: ChunkRow): ChunkRecord {
  return {
    id: chunkIdForIndex(row.index),
    index: row.index,
    audioPath: row.audio_key ? pathForKey(campaignsDir, row.audio_key) : "",
    transcriptPath: row.transcript_key ? pathForKey(campaignsDir, row.transcript_key) : undefined,
    status: row.status,
    error: row.error ?? undefined,
    skipReason: row.skip_reason ?? undefined,
    analysis: row.analysis ? normalizeAnalysis(row.analysis) : undefined,
    composedImagePrompt: row.composed_image_prompt ?? undefined,
    imagePath: row.image_key ? pathForKey(campaignsDir, row.image_key) : undefined,
    startedAt: row.started_at,
    completedAt: row.completed_at ?? undefined,
    recapCaption: row.recap_caption ?? undefined,
    recapCaptionLanguage: row.recap_caption_language ?? undefined,
    recapCaptionGeneratedAt: row.recap_caption_generated_at ?? undefined,
    offTopic: row.off_topic ?? undefined,
    speakerAttribution: row.speaker_attribution ?? undefined,
  };
}

/** Upgrades pre-split scene shapes in place (see normalizeSceneState) — carried over from the old parsePersistedSession() so an older row's `current_scene` (characters_present as string[]) still loads correctly. */
function normalizeAnalysis(analysis: SceneAnalysis): SceneAnalysis {
  if (analysis.current_scene) analysis.current_scene = normalizeSceneState(analysis.current_scene);
  return analysis;
}

/** Scans game_sessions for a campaign's past sessions, newest-created first (not `updated_at` — that churns on every chunk/fact write and reorders the list under the DM's cursor mid-session). Read-only. */
export async function listSessions(
  pool: pg.Pool,
  campaignId: string,
  recapThresholds?: { minImages: number; captionCoverageMin: number },
): Promise<SessionSummary[]> {
  const sessionsRes = await pool.query<{ id: number; slug: string; name: string | null; created_at: string; updated_at: string; test_mode: boolean; recap: RecapRecord | null; carryover: string | null; style_preset_id: string | null; recording_started_at: string | null; recorded_seconds: number; sequence_number: number }>(
    `SELECT id, slug, name, created_at, updated_at, test_mode, recap, carryover, style_preset_id, recording_started_at, recorded_seconds,
            row_number() OVER (ORDER BY created_at ASC, id ASC)::int AS sequence_number
     FROM game_sessions WHERE campaign_id = $1 AND deleted_at IS NULL ORDER BY created_at DESC, id DESC`,
    [campaignId],
  );
  const summaries: SessionSummary[] = [];
  for (const session of sessionsRes.rows) {
    const chunksRes = await pool.query<{ status: ChunkRecord["status"]; image_key: string | null; recap_caption: string | null }>(
      `SELECT status, image_key, recap_caption FROM chunks WHERE session_id = $1 ORDER BY index ASC`,
      [session.id],
    );
    const doneCount = chunksRes.rows.filter((c) => c.status === "DONE").length;
    const failedCount = chunksRes.rows.filter((c) => c.status === "FAILED").length;
    const lastImage = [...chunksRes.rows].reverse().find((c) => c.image_key);
    const eligibility = computeRecapEligibility(
      chunksRes.rows.map((c) => ({ imagePath: c.image_key ?? undefined, recapCaption: c.recap_caption ?? undefined })),
      recapThresholds,
    );
    summaries.push({
      id: session.slug,
      campaignId,
      name: session.name ?? undefined,
      createdAt: new Date(session.created_at).toISOString(),
      updatedAt: new Date(session.updated_at).toISOString(),
      sequenceNumber: Number(session.sequence_number),
      recordingStartedAt: session.recording_started_at ? new Date(session.recording_started_at).toISOString() : undefined,
      recordedSeconds: Number(session.recorded_seconds),
      chunkCount: chunksRes.rows.length,
      doneCount,
      failedCount,
      hasImage: !!lastImage,
      imageUrl: lastImage?.image_key ? `/media/${lastImage.image_key}` : undefined,
      testMode: session.test_mode || undefined,
      stylePresetId: session.style_preset_id ?? undefined,
      carryover: session.carryover ?? undefined,
      recapEligible: eligibility.recapEligible,
      recapIneligibleReason: eligibility.recapIneligibleReason,
      recapStatus: session.recap?.status,
    });
  }
  return summaries;
}

/**
 * Finds the most recently updated *other* session in the same campaign that
 * has generated at least one image — used as TV-page context for a brand
 * new session that hasn't produced its own image yet. Deliberately its own
 * `updated_at`-ordered query rather than `listSessions()` (which orders by
 * `created_at` for the DM-facing list, per) — this is a "what's
 * freshest to show on screen" lookup, not a session list.
 */
async function findMostRecentOtherSessionImage(
  pool: pg.Pool,
  campaignId: string,
  excludeSessionId: string,
): Promise<string | undefined> {
  const sessionsRes = await pool.query<{ id: number; slug: string }>(
    `SELECT id, slug FROM game_sessions WHERE campaign_id = $1 AND slug != $2 AND deleted_at IS NULL ORDER BY updated_at DESC`,
    [campaignId, excludeSessionId],
  );
  for (const session of sessionsRes.rows) {
    const chunksRes = await pool.query<{ image_key: string | null }>(
      `SELECT image_key FROM chunks WHERE session_id = $1 AND image_key IS NOT NULL ORDER BY index DESC LIMIT 1`,
      [session.id],
    );
    const key = chunksRes.rows[0]?.image_key;
    if (key) return `/media/${key}`;
  }
  return undefined;
}

/**
 * Distinguishes the two "nothing to upload to" cases the chunks route needs
 * before it even looks at the request body: a session id that never
 * existed for this campaign (typo, wrong campaign — genuinely 404) from one
 * that existed but is soft-deleted (trash card) — always 410
 * regardless of `lateChunkWindowMinutes`, since restoring it doesn't
 * retroactively make a queued upload valid again without the DM restoring
 * it first. Ended-but-not-deleted is deliberately NOT resolved here — that
 * case depends on the window, which only `findLateChunkSession` (used by
 * RecordingController.uploadChunk) knows how to evaluate.
 */
export async function getSessionUploadGateStatus(
  pool: pg.Pool,
  campaignId: string,
  sessionId: string,
): Promise<"not_found" | "deleted" | "ok"> {
  const res = await pool.query<{ deleted_at: string | null }>(
    `SELECT deleted_at FROM game_sessions WHERE campaign_id = $1 AND slug = $2`,
    [campaignId, sessionId],
  );
  const row = res.rows[0];
  if (!row) return "not_found";
  return row.deleted_at ? "deleted" : "ok";
}

/** processing.active is forced false once a chunk has sat in a non-terminal status this long — a stuck/crashed worker must not spin the TV's processing indicator forever (§2); showing a stale "working on it" is worse than showing nothing. */
export const PROCESSING_STALE_MS = 10 * 60 * 1000;

const PROCESSING_STAGE_BY_STATUS: Partial<Record<ChunkRecord["status"], "stt" | "analysis" | "image">> = {
  TRANSCRIBING: "stt",
  ANALYZING: "analysis",
  GENERATING_IMAGE: "image",
};

/** Single source of truth for "is this session still working on a chunk" (§1) — read straight off the same chunks rows chunk-processor.ts writes, so it holds for both JOBS_BACKEND=inline and pgboss with no separate state to keep in sync. */
export interface ProcessingState {
  active: boolean;
  chunkId?: string;
  stage?: "stt" | "analysis" | "image";
  since?: string;
}

async function getProcessingState(pool: pg.Pool, dbSessionId: number): Promise<ProcessingState> {
  const res = await pool.query<{ index: number; status: ChunkRecord["status"]; started_at: string }>(
    `SELECT index, status, started_at FROM chunks WHERE session_id = $1 AND status NOT IN ('DONE', 'FAILED') ORDER BY index ASC LIMIT 1`,
    [dbSessionId],
  );
  const row = res.rows[0];
  if (!row) return { active: false };
  const since = new Date(row.started_at).toISOString();
  if (Date.now() - new Date(row.started_at).getTime() > PROCESSING_STALE_MS) return { active: false };
  return { active: true, chunkId: chunkIdForIndex(row.index), stage: PROCESSING_STAGE_BY_STATUS[row.status], since };
}

/**
 * Reads a single session's detail (for the session-scoped TV page) directly
 * from Postgres, without requiring it to be the live SessionManager's active
 * session. Returns undefined if the session doesn't exist.
 *
 * "Fresh" sessions (no image generated yet in this session, e.g. just
 * started) fall back to showing the last image from the most recently
 * updated other session in the campaign, purely for visual context while
 * the story catches up. A session that already has its own image (whether
 * brand new-but-progressed, or resumed via "Continue") always shows that.
 *
 * If there's no other-session image to fall back to either (e.g. a brand
 * new campaign with zero prior sessions), `campaignPhotoUrl` — the
 * campaign's manually-uploaded reference photo, when set — is used as the
 * final fallback so the TV page shows something recognisable instead of a
 * blank screen.
 */
export async function getSessionDetail(
  pool: pg.Pool,
  campaignId: string,
  sessionId: string,
  campaignPhotoUrl?: string,
): Promise<{ id: string; campaignId: string; name?: string; imageUrl?: string; images: string[]; isFresh: boolean; updatedAt: string; processing: ProcessingState } | undefined> {
  const sessionRes = await pool.query<{ id: number; name: string | null; updated_at: string }>(
    `SELECT id, name, updated_at FROM game_sessions WHERE campaign_id = $1 AND slug = $2 AND deleted_at IS NULL`,
    [campaignId, sessionId],
  );
  const session = sessionRes.rows[0];
  if (!session) return undefined;
  const chunksRes = await pool.query<{ image_key: string | null }>(
    `SELECT image_key FROM chunks WHERE session_id = $1 ORDER BY index ASC`,
    [session.id],
  );
  const images = chunksRes.rows.filter((c) => c.image_key).map((c) => `/media/${c.image_key}`);
  const isFresh = images.length === 0;
  const imageUrl = !isFresh
    ? images[images.length - 1]
    : (await findMostRecentOtherSessionImage(pool, campaignId, sessionId)) ?? campaignPhotoUrl;
  const processing = await getProcessingState(pool, session.id);
  return {
    id: sessionId,
    campaignId,
    name: session.name ?? undefined,
    updatedAt: new Date(session.updated_at).toISOString(),
    isFresh,
    imageUrl,
    images: isFresh && imageUrl ? [imageUrl] : images,
    processing,
  };
}

/**
 * Edits name/initialDescription/style on a past (inactive) session directly
 * in Postgres, without going through a live SessionManager instance.
 *
 * stylePresetId/styleCustomText are tri-state: `undefined` (key omitted)
 * leaves the column untouched, an explicit `null` clears it (the "Same as
 * campaign" reset — session falls through to the campaign's style, see
 * resolveStyle()). A plain COALESCE($n, col) can't express that distinction
 * (it treats "clear" and "don't touch" identically), so each field only
 * joins the SET list when the caller actually supplied it.
 */
export async function updatePersistedSessionMeta(
  pool: pg.Pool,
  campaignId: string,
  sessionId: string,
  patch: { name?: string; initialDescription?: string; stylePresetId?: string | null; styleCustomText?: string | null },
): Promise<void> {
  const sets: string[] = [];
  const values: unknown[] = [campaignId, sessionId];
  const set = (column: string, value: unknown) => {
    values.push(value);
    sets.push(`${column} = $${values.length}`);
  };
  if (patch.name !== undefined) set("name", patch.name);
  if (patch.initialDescription !== undefined) set("initial_description", patch.initialDescription);
  if (patch.stylePresetId !== undefined) set("style_preset_id", patch.stylePresetId);
  if (patch.styleCustomText !== undefined) set("style_custom_text", patch.styleCustomText);
  if (sets.length === 0) return;
  await pool.query(
    `UPDATE game_sessions SET ${sets.join(", ")}, updated_at = now() WHERE campaign_id = $1 AND slug = $2 AND deleted_at IS NULL`,
    values,
  );
}

/**
 * F18: read-only chunk list for the control-room session inspector — works
 * for any session (active or past) by reading Postgres directly, independent
 * of whichever session SessionManager currently has live in memory. Never
 * mutates anything and never changes the active session.
 */
export async function getPersistedSessionChunks(
  pool: pg.Pool,
  campaignId: string,
  sessionId: string,
): Promise<{ id: string; index: number; status: ChunkRecord["status"]; error?: string; reason?: string; evidence?: Pick<NonNullable<SceneAnalysis["story"]>["events"][number], "who" | "target" | "evidence">[]; imageUrl?: string; hasTranscript: boolean; offTopic?: boolean }[] | undefined> {
  const sessionRes = await pool.query<{ id: number }>(
    `SELECT id FROM game_sessions WHERE campaign_id = $1 AND slug = $2 AND deleted_at IS NULL`,
    [campaignId, sessionId],
  );
  const dbSessionId = sessionRes.rows[0]?.id;
  if (dbSessionId === undefined) return undefined;
  const chunksRes = await pool.query<{ index: number; status: ChunkRecord["status"]; error: string | null; skip_reason: string | null; analysis: SceneAnalysis | null; image_key: string | null; transcript_key: string | null; off_topic: boolean | null }>(
    `SELECT index, status, error, skip_reason, analysis, image_key, transcript_key, off_topic FROM chunks WHERE session_id = $1 ORDER BY index ASC`,
    [dbSessionId],
  );
  return chunksRes.rows.map((c) => ({
    id: chunkIdForIndex(c.index),
    index: c.index,
    status: c.status,
    error: c.error ?? undefined,
    reason: c.analysis?.reason ?? c.skip_reason ?? undefined,
    evidence: c.analysis?.story?.events.map(({ who, target, evidence }) => ({ who, target, evidence })),
    imageUrl: c.image_key ? `/media/${c.image_key}` : undefined,
    hasTranscript: !!c.transcript_key,
    offTopic: c.off_topic ?? undefined,
  }));
}

/** F18: single chunk's transcript/analysis/image for the read-only inspector — same disk-direct approach as getPersistedSessionChunks(), so it works for a past session without touching the active one. Needs campaignsDir only to re-read the transcript's actual text (never stored in Postgres — see chunk-processor.ts). */
export async function getPersistedSessionChunkDetail(
  pool: pg.Pool,
  campaignsDir: string,
  campaignId: string,
  sessionId: string,
  chunkId: string,
): Promise<{ id: string; status: ChunkRecord["status"]; error?: string; skipReason?: string; transcript?: string; analysis?: SceneAnalysis; composedImagePrompt?: string; imageUrl?: string; imageMeta?: ImageMeta; offTopic?: boolean; speakerAttribution?: ChunkRecord["speakerAttribution"] } | undefined> {
  const sessionRes = await pool.query<{ id: number }>(
    `SELECT id FROM game_sessions WHERE campaign_id = $1 AND slug = $2 AND deleted_at IS NULL`,
    [campaignId, sessionId],
  );
  const dbSessionId = sessionRes.rows[0]?.id;
  if (dbSessionId === undefined) return undefined;
  const chunksRes = await pool.query<ChunkRow>(
    `SELECT index, audio_key, transcript_key, image_key, status, error, analysis, skip_reason, composed_image_prompt, started_at, completed_at, off_topic, speaker_attribution FROM chunks WHERE session_id = $1 ORDER BY index ASC`,
    [dbSessionId],
  );
  const row = chunksRes.rows.find((c) => chunkIdForIndex(c.index) === chunkId);
  if (!row) return undefined;
  const transcript = row.transcript_key
    ? await readFile(pathForKey(campaignsDir, row.transcript_key), "utf-8").catch(() => undefined)
    : undefined;
  return {
    id: chunkId,
    status: row.status,
    error: row.error ?? undefined,
    skipReason: row.skip_reason ?? undefined,
    transcript,
    analysis: row.analysis ? normalizeAnalysis(row.analysis) : undefined,
    composedImagePrompt: row.composed_image_prompt ?? undefined,
    imageUrl: row.image_key ? `/media/${row.image_key}` : undefined,
    imageMeta: row.image_key ? await getImageMeta(pool, dbSessionId, row.index) : undefined,
    offTopic: row.off_topic ?? undefined,
    speakerAttribution: row.speaker_attribution ?? undefined,
  };
}

/** Provenance summary for the inspector/admin UI (images passport, migration 0035) — model/style/source/when, never the full prompt/refs. Returns undefined if no passport row exists yet (e.g. images generated before the passport table shipped). */
export interface ImageMeta {
  model?: string;
  stylePresetId?: string;
  source: "generated" | "uploaded" | "crop" | "stylized";
  createdAt: string;
}

async function getImageMeta(pool: pg.Pool, dbSessionId: number, chunkIndex: number): Promise<ImageMeta | undefined> {
  const res = await pool.query<{ model: string | null; style_preset_id: string | null; source: ImageMeta["source"]; created_at: string }>(
    `SELECT model, style_preset_id, source, created_at FROM images
     WHERE session_id = $1 AND chunk_index = $2 AND kind = 'scene' AND deleted_at IS NULL
     ORDER BY created_at DESC LIMIT 1`,
    [dbSessionId, chunkIndex],
  );
  const row = res.rows[0];
  if (!row) return undefined;
  return { model: row.model ?? undefined, stylePresetId: row.style_preset_id ?? undefined, source: row.source, createdAt: row.created_at };
}

/** Permanently deletes a session's database rows in one transaction, then its stored media. */
export async function purgeSessionPermanently(
  pool: pg.Pool,
  campaignsDir: string,
  graph: CampaignGraphManager,
  objectStore: ObjectStore | undefined,
  campaignId: string,
  sessionId: string,
  cards?: EntityCardManager,
): Promise<void> {
  await checkSessionPath(campaignsDir, campaignId, sessionId);
  const client = await pool.connect();
  let row: { id: number; recap: RecapRecord | null } | undefined;
  const keys: string[] = [];
  try {
    await client.query("BEGIN");
    const sessionRes = await client.query<{ id: number; recap: RecapRecord | null }>(
      `SELECT id, recap FROM game_sessions WHERE campaign_id = $1 AND slug = $2 FOR UPDATE`,
      [campaignId, sessionId],
    );
    row = sessionRes.rows[0];
    if (row) {
      await checkSessionPath(campaignsDir, campaignId, String(row.id));
      const chunksRes = await client.query<{ audio_key: string | null; transcript_key: string | null; image_key: string | null }>(
        `SELECT audio_key, transcript_key, image_key FROM chunks WHERE session_id = $1`, [row.id],
      );
      const samplesRes = await client.query<{ storage_key: string }>(
        `SELECT storage_key FROM rollcall_samples WHERE session_id = $1`, [row.id],
      );
      keys.push(...chunksRes.rows.flatMap((c) => [c.audio_key, c.transcript_key, c.image_key]).filter((key): key is string => !!key));
      keys.push(...samplesRes.rows.map((sample) => sample.storage_key));
      if (row.recap?.audioPath) keys.push(row.recap.audioPath);

      await client.query(`DELETE FROM fact_extraction_calls WHERE campaign_id = $1 AND session_id = $2`, [campaignId, sessionId]);
      await graph.purgeSessionContributions(campaignId, sessionId, client);
      const cardManager = cards ?? new EntityCardManager(pool);
      await cardManager.purgeSessionContributions(campaignId, sessionId, client);
      await client.query("DELETE FROM game_sessions WHERE id = $1", [row.id]);
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
  if (!row) return;

  if (objectStore) {
    await Promise.all(keys.map((key) => objectStore.deleteObject(key).catch((err) => {
      console.error(`[session-purge] failed to delete object ${key} for session ${sessionId}:`, err);
    })));
  }
  await rm(path.join(sessionDirs(campaignsDir, campaignId, String(row.id)).root, "rollcall"), { recursive: true, force: true });
  await rm(sessionDirs(campaignsDir, campaignId, sessionId).root, { recursive: true, force: true });
}

/**
 * Holds in-memory state for whichever session is currently active (if any),
 * mirrored to the `game_sessions`/`chunks` Postgres tables on every
 * meaningful change so a session can be resumed ("Continue") after the app
 * restarts. Audio, transcripts and images live as plain files alongside it
 * (see ObjectStore — the disk driver's root is campaignsDir, so these are
 * also its keys). There is no cross-session memory — each session is
 * self-contained.
 *
 * DB-write reliability contract (design doc §8 risk 2): audio bytes are
 * written to the object store synchronously *before* any DB write happens
 * (see RecordingController.uploadChunk) — losing the Postgres connection
 * mid-chunk must never lose already-written audio. Every DB write here
 * (session-row update, chunk upsert) goes through `schedule()`, which
 * retries with backoff (see src/db/retry.ts) and — on final failure — logs
 * and moves on rather than throwing, so a DB outage degrades to "state
 * updates aren't being saved" instead of crashing the session/recording.
 */
/**
 * Recap generation reads/writes go straight to Postgres — independent of
 * whichever session SessionManager instance (if any) currently has this
 * session loaded in memory, same pattern as getPersistedSessionChunks().
 */
export interface RecapSessionContext {
  dbId: number;
  language?: string;
  /** Campaign's language at call time — distinct from `language` (the session's language when it was recorded). Recap narration is read by a human now, so it must follow the live campaign setting even if the campaign's language changed after this session was recorded (fact-extraction-analysis.md §1: "each model call reads campaign.language at call time"). */
  campaignLanguage?: string;
  recap?: RecapRecord;
  chunks: { id: string; imagePath?: string; recapCaption?: string; story?: SceneAnalysis["story"]; offTopic?: boolean }[];
}

export async function getRecapSessionContext(
  pool: pg.Pool,
  campaignsDir: string,
  campaignId: string,
  sessionId: string,
): Promise<RecapSessionContext | undefined> {
  const sessionRes = await pool.query<{ id: number; language: string | null; recap: RecapRecord | null; campaign_language: string | null }>(
    `SELECT gs.id, gs.language, gs.recap, c.language AS campaign_language
     FROM game_sessions gs JOIN campaigns c ON c.id = gs.campaign_id
     WHERE gs.campaign_id = $1 AND gs.slug = $2 AND gs.deleted_at IS NULL`,
    [campaignId, sessionId],
  );
  const session = sessionRes.rows[0];
  if (!session) return undefined;
  const chunksRes = await pool.query<{ index: number; image_key: string | null; recap_caption: string | null; analysis: SceneAnalysis | null; off_topic: boolean | null }>(
    `SELECT index, image_key, recap_caption, analysis, off_topic FROM chunks WHERE session_id = $1 ORDER BY index ASC`,
    [session.id],
  );
  return {
    dbId: session.id,
    language: session.language ?? undefined,
    campaignLanguage: session.campaign_language ?? undefined,
    recap: session.recap ?? undefined,
    chunks: chunksRes.rows.map((c) => ({
      id: chunkIdForIndex(c.index),
      imagePath: c.image_key ? pathForKey(campaignsDir, c.image_key) : undefined,
      recapCaption: c.recap_caption ?? undefined,
      story: c.analysis?.story,
      offTopic: c.off_topic ?? undefined,
    })),
  };
}

/** Merges a patch into game_sessions.recap (JSONB) and returns the resulting record. */
export async function updateRecapRecord(pool: pg.Pool, dbId: number, patch: Partial<RecapRecord>): Promise<RecapRecord> {
  const res = await pool.query<{ recap: RecapRecord }>(
    `UPDATE game_sessions SET recap = COALESCE(recap, '{}'::jsonb) || $2::jsonb, updated_at = now() WHERE id = $1 RETURNING recap`,
    [dbId, JSON.stringify(patch)],
  );
  return res.rows[0].recap;
}

/** Scans all sessions for recaps stuck GENERATING_* — a process restart abandoned them mid-flight. */
export async function recoverInterruptedRecaps(pool: pg.Pool): Promise<number> {
  const res = await pool.query(
    `UPDATE game_sessions SET recap = recap || jsonb_build_object('status', 'FAILED', 'error', 'Recap generation was interrupted by a restart; retry it.'), updated_at = now()
     WHERE recap->>'status' IN ('GENERATING_SCRIPT', 'GENERATING_AUDIO')`,
  );
  return res.rowCount ?? 0;
}

export class SessionManager extends EventEmitter {
  private id?: string;
  private dbId?: number;
  private campaignId?: string;
  private dirs?: SessionDirs;
  private createdAt?: string;

  private name?: string;
  private initialDescription?: string;
  private stylePresetId?: string;
  private styleCustomText?: string;
  private language?: string;
  /** Stamped at startNew() time from the settings.testMode flag active at creation — never changes afterwards for this session. */
  private testMode = false;

  private status: SessionStatus = "IDLE";
  private recording = false;
  /** ADR 0001 §4.1: mirrors game_sessions.lifecycle for the loaded session — 'ACTIVE' from startNew()/continueExisting() until the DB watchdog or endSession() flips it, so the "one active recording per campaign" invariant (partial unique index, `WHERE lifecycle <> 'ENDED'`) is enforced in Postgres, not just this process's RecordingController.busy. Widened from the original ACTIVE|ENDED pair to match migration 0028's CHECK constraint (DISCONNECTED/PAUSED added by the session-watchdog job) — this field is a read-mostly mirror for snapshot()/rehydration; the watchdog job (session-watchdog-job.ts) is the only writer of DISCONNECTED/PAUSED transitions, done directly via SQL rather than through this in-memory class (see its doc comment). */
  private lifecycle: "ACTIVE" | "DISCONNECTED" | "PAUSED" | "ENDED" = "ENDED";
  /** Last heartbeat/chunk-arrival timestamp persisted to game_sessions.last_heartbeat_at — read by session-watchdog.ts so a disconnect timeout is computed from DB time, not a setTimeout that dies with the process. */
  private lastHeartbeatAt?: string;
  private endReason?: string;
  /** When this session's recording first actually began (game_sessions.recording_started_at) — set once by markRecordingStarted(), unlike createdAt (session-creation time, possibly before the DM hit Record). Undefined for a session that was created but never recorded. */
  private recordingStartedAt?: string;
  /** Cumulative recorded seconds excluding pauses (game_sessions.recorded_seconds) — bumped by RecordingController at each pause/stop boundary via addRecordedSeconds(); also the session-lifecycle watchdog's 12h ceiling input. */
  private recordedSeconds = 0;
  private chunkDurationSeconds: number;
  private chunkElapsedSeconds = 0;

  private chunks = new Map<string, ChunkRecord>();
  private chunkOrder: string[] = [];

  private currentScene?: SceneAnalysis["current_scene"];
  private lastSummary?: string;
  /** The "previously on…" recap this session leaves behind for whichever session picks up the campaign next — see carryover.ts and endSession(). Undefined until the session ends with at least one analysed chunk. */
  private carryover?: string;
  /** What THIS session received from its predecessor at creation time (pre-fills the New Session dialog's "Where we left off" field, editable there before the first chunk is analysed). */
  private carryoverContext?: string;
  private previousImagePath?: string;
  private previousImageDescription?: string;
  private currentImageUrl?: string;
  /** Stable per-session seed for scene image generation (the project's decision, 2026-09-26) — generated once at startNew()/continueExisting() (never regenerated), sent to capability-supporting models (see model-capabilities.ts) so the session's images render a consistent look. Reference-image generation seeds per-generation instead (see the reference-library card), never from this. */
  private imageSeed?: number;
  // Index (ChunkRecord.index) of the chunk that most recently promoted its
  // result into the live scene/image state. Retrying an older chunk (one
  // whose newer siblings have already advanced the story past it) must
  // repair that chunk's own stored artifacts without rewinding what the
  // DM/TV currently see as "now" — see setScene()/setCurrentImage().
  private lastSceneChunkIndex?: number;
  private lastImageChunkIndex?: number;
  /**
   * Card 4 (session lifecycle) step 5: chunk-order boundary the auto-pause
   * silent/off-topic streak scan starts from (inclusive) — reset to the next
   * chunk's index on every startNew()/continueExisting()/resumeRecording()
   * so an old streak from before a Continue can't immediately re-trigger the
   * rule. undefined = scan the whole session (fresh session, never resumed).
   */
  private autoPauseScanFromChunkIndex?: number;

  private imageGenStatus: ImageGenStatus = "IDLE";
  private logs: LogEntry[] = [];
  private errors: string[] = [];
  /**
   * F1 (code review): true only for the scratch instance
   * `loadForProcessing()` builds for a `chunk.process` job. That instance
   * reads a stale snapshot of lifecycle/recording/paused_at/ended_at/etc at
   * load time and never refreshes it mid-run — persist()'s normal
   * full-row UPDATE would blindly write that stale snapshot back once the
   * job finishes, resurrecting a session the DM stopped (or clobbering a
   * pause/heartbeat another pod wrote) in the race window. When true,
   * updateSessionRow() narrows to the pipeline columns this instance
   * actually owns (current_scene/last_summary/previous_image_*) and appends
   * `pendingLogAppends` onto `logs` in Postgres instead of overwriting it.
   */
  private processingOnly = false;
  /** New log() entries not yet appended to game_sessions.logs — only populated/drained when processingOnly (see its doc comment). */
  private pendingLogAppends: LogEntry[] = [];
  private lastWrite: Promise<void> = Promise.resolve();
  // F13: when the current status enters a processing stage this records when
  // it started, so the UI can show elapsed time on a potentially-stalled
  // provider call instead of leaving it silent; cleared once the stage ends.
  private stageStartedAt?: string;
  // F13: how many chunks are queued behind whatever is currently processing —
  // set externally by RecordingController, which owns the actual queue.
  private queueDepth = 0;
  // Set by RecordingController on pauseRecording()/resumeRecording() — ISO
  // timestamp of when the current pause began, so the UI can show a running
  // "Paused Xm" indicator. Undefined while not paused.
  private pausedAt?: string;

  constructor(
    private readonly pool: pg.Pool,
    private readonly campaignsDir: string,
    defaultChunkDurationSeconds: number,
    /** Test seam: overrides the real backoff delay in schedule()'s withRetry call, so a test exercising the DB-write-permanently-fails path doesn't have to sleep through real backoff. */
    private readonly retrySleep?: (ms: number) => Promise<void>,
    /** ADR 0001 §5: stamped on every pg_notify this instance sends, so the pod that made the write can ignore its own NOTIFY (it already applied the write locally via emitState()) — see events/event-bus.ts. */
    private readonly podId?: string,
    /**
     * ADR 0001 card 6: rehydrating a session's transcript text (loadSessionRow,
     * below) must read through the object store when STORAGE_DRIVER=s3 —
     * transcripts are written via chunk-processor's writeArtifact(), which
     * only produces a local file for the disk driver. Without this, a
     * chunk.process job resumed on any pod (a redelivery, or a retry that
     * lands on a different worker than the one that transcribed) would find
     * transcriptPath set but transcript empty and silently re-transcribe
     * (and re-bill) a chunk that already succeeded. Optional for back-compat
     * with tests/callers that construct a SessionManager with no store
     * (disk-only behaviour, matching every other back-compat objectStore
     * fallback in this codebase).
     */
    private readonly objectStore?: ObjectStore,
  ) {
    super();
    this.chunkDurationSeconds = defaultChunkDurationSeconds;
  }

  get sessionId(): string | undefined {
    return this.id;
  }

  /** Mirrors game_sessions.lifecycle for the loaded session (see the field's own doc comment). */
  get lifecycleState(): "ACTIVE" | "DISCONNECTED" | "PAUSED" | "ENDED" {
    return this.lifecycle;
  }

  get activeCampaignId(): string | undefined {
    return this.campaignId;
  }

  /** game_sessions.last_heartbeat_at for the loaded session (see the field's own doc comment) — undefined before any heartbeat/chunk has been recorded. */
  get heartbeatAt(): string | undefined {
    return this.lastHeartbeatAt;
  }

  /** Postgres game_sessions.id for the active session (see generation_costs FK) — undefined until startNew()/continueExisting() has run. */
  get dbSessionId(): number | undefined {
    return this.dbId;
  }

  get activeDirs(): SessionDirs | undefined {
    return this.dirs;
  }

  /** Stable per-session image seed (see the field's own doc comment) — undefined until startNew()/continueExisting() has run. */
  getImageSeed(): number | undefined {
    return this.imageSeed;
  }

  /** True once a real scene image has been generated for the active session — as opposed to currentImageUrl merely holding a campaign cover placeholder. */
  get hasSceneImage(): boolean {
    return !!this.previousImagePath;
  }

  private keyFor(absPath: string): string {
    return keyFor(this.campaignsDir, absPath);
  }

  // --- session lifecycle ---------------------------------------------------

  /** Caller serializes lifecycle mutations and checks the recorder/processing queue. Soft-delete: sets `deleted_at`/`deleted_by`, leaves the DB row and fs tree in place so restoreSession() can undo it within the 30-day trash window (retention-sweep-job.ts's daily sweep calls purgeSessionPermanently() once that window passes). ownerId is a free-text audit label (account email or a self-host default), never a FK — see migration 0033's doc comment. */
  async deleteSession(campaignId: string, id: string, deletedBy: string): Promise<void> {
    await checkSessionPath(this.campaignsDir, campaignId, id);
    const active = this.id === id && this.campaignId === campaignId;
    if (active && (this.recording || ["TRANSCRIBING", "ANALYZING", "GENERATING_IMAGE"].includes(this.status))) {
      throw new SessionOperationError("Stop recording and wait for processing before deleting this session.", 409);
    }
    await this.flush();
    await this.pool.query(
      "UPDATE game_sessions SET deleted_at = now(), deleted_by = $3 WHERE campaign_id = $1 AND slug = $2 AND deleted_at IS NULL",
      [campaignId, id, deletedBy],
    );
    if (!active) return;
    this.id = this.campaignId = this.createdAt = undefined;
    this.dbId = undefined;
    this.dirs = undefined;
    this.name = this.initialDescription = undefined;
    this.stylePresetId = this.styleCustomText = undefined;
    this.language = undefined;
    this.testMode = false;
    this.status = "IDLE";
    this.recording = false;
    this.lifecycle = "ENDED";
    this.lastHeartbeatAt = undefined;
    this.endReason = undefined;
    this.chunkElapsedSeconds = 0;
    this.chunks.clear();
    this.chunkOrder = [];
    this.currentScene = undefined;
    this.lastSummary = this.previousImagePath = this.previousImageDescription = this.currentImageUrl = undefined;
    this.lastSceneChunkIndex = undefined;
    this.lastImageChunkIndex = undefined;
    this.imageGenStatus = "IDLE";
    this.logs = [];
    this.errors = [];
    this.emitState();
  }

  /** Undo of deleteSession(), within the 30-day trash window (game_sessions.deleted_at IS NOT NULL and not yet swept by retention-sweep-job.ts) — never called on the active in-memory session since deleteSession() already cleared it. */
  async restoreSession(campaignId: string, id: string): Promise<void> {
    await checkSessionPath(this.campaignsDir, campaignId, id);
    await this.pool.query(
      "UPDATE game_sessions SET deleted_at = NULL, deleted_by = NULL WHERE campaign_id = $1 AND slug = $2 AND deleted_at IS NOT NULL",
      [campaignId, id],
    );
  }

  /**
   * Ends any *other* row still live (ACTIVE/DISCONNECTED/PAUSED, i.e. not
   * ENDED) for this campaign before a new/continued session supersedes it —
   * startNew()/continueExisting() both call this first, scoped to the
   * campaign (not `this.dbId`) so it also covers a stale live row left
   * behind by a different SessionManager instance (e.g. a crashed process
   * that never got to call endSession(), or a caller that starts a new
   * session without going through the normal stop-first flow). Matches the
   * partial unique index (game_sessions_one_live_per_campaign, `WHERE
   * lifecycle <> 'ENDED'`) — a stale DISCONNECTED/PAUSED row blocks a new
   * session exactly like a stale ACTIVE one would, so both must be ended
   * here too. `excludeSlug` lets continueExisting() rehydrate an
   * already-live row (the S1 restart case) without first wiping its own
   * recording/pausedAt state out from under itself. A no-op when nothing
   * else is live for the campaign.
   */
  private async endActiveRow(campaignId: string, reason: string, excludeSlug?: string): Promise<void> {
    await this.pool.query(
      `UPDATE game_sessions SET lifecycle = 'ENDED', recording = false, paused_at = NULL, ended_at = now(), end_reason = $2, updated_at = now() WHERE campaign_id = $1 AND lifecycle <> 'ENDED' AND slug IS DISTINCT FROM $3`,
      [campaignId, reason, excludeSlug ?? null],
    );
  }

  async startNew(
    campaignId: string,
    chunkDurationSeconds: number,
    opts?: { name?: string; initialDescription?: string; carryoverContext?: string; testMode?: boolean; stylePresetId?: string; styleCustomText?: string; language?: string },
  ): Promise<SessionDirs> {
    await this.endActiveRow(campaignId, "superseded by a new session");
    const id = newSessionId();
    const dirs = sessionDirs(this.campaignsDir, campaignId, id);
    await mkdir(dirs.audio, { recursive: true });
    await mkdir(dirs.transcripts, { recursive: true });
    await mkdir(dirs.images, { recursive: true });

    this.id = id;
    this.campaignId = campaignId;
    this.dirs = dirs;
    this.createdAt = new Date().toISOString();
    this.name = opts?.name;
    this.initialDescription = opts?.initialDescription;
    // Undefined (the caller never mentioned it, e.g. a test or a non-UI
    // caller) means auto-fill from the campaign's last ended session; an
    // explicit "" from the New Session dialog means the DM cleared the
    // pre-filled suggestion and no carryover should be used at all.
    this.carryoverContext = opts?.carryoverContext !== undefined ? opts.carryoverContext : await findLatestCarryover(this.pool, campaignId);
    this.stylePresetId = opts?.stylePresetId;
    this.styleCustomText = opts?.styleCustomText;
    this.language = opts?.language;
    this.testMode = opts?.testMode ?? false;
    this.chunkDurationSeconds = chunkDurationSeconds;
    // F6: without this, a fresh session created right after an old one was
    // stopped mid-chunk inherits that stale elapsed value until the first
    // real tick overwrites it — briefly showing a misleading countdown.
    this.chunkElapsedSeconds = 0;
    this.chunks = new Map();
    this.chunkOrder = [];
    this.currentScene = undefined;
    this.lastSummary = undefined;
    this.carryover = undefined;
    this.previousImagePath = undefined;
    this.previousImageDescription = undefined;
    this.currentImageUrl = undefined;
    this.lastSceneChunkIndex = undefined;
    this.lastImageChunkIndex = undefined;
    this.imageGenStatus = "IDLE";
    this.logs = [];
    this.errors = [];
    this.lifecycle = "ACTIVE";
    this.lastHeartbeatAt = new Date().toISOString();
    this.endReason = undefined;
    this.autoPauseScanFromChunkIndex = undefined;
    // A brand new session hasn't recorded anything yet — markRecordingStarted()
    // stamps recordingStartedAt the first time beginRecording() actually runs.
    this.recordingStartedAt = undefined;
    this.recordedSeconds = 0;
    // Fits safely in a JS number (< 2^53) and Postgres BIGINT; generated
    // fresh per session, never reused across sessions (see the field doc).
    this.imageSeed = randomBytes(4).readUInt32BE(0);

    let res;
    try {
      res = await this.pool.query<{ id: number }>(
        `INSERT INTO game_sessions (campaign_id, slug, name, initial_description, carryover_context, style_preset_id, style_custom_text, language, chunk_duration_seconds, test_mode, logs, lifecycle, last_heartbeat_at, image_seed)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, '[]', 'ACTIVE', $11, $12) RETURNING id`,
        [campaignId, id, this.name ?? null, this.initialDescription ?? null, this.carryoverContext ?? null, this.stylePresetId ?? null, this.styleCustomText ?? null, this.language ?? null, this.chunkDurationSeconds, this.testMode, this.lastHeartbeatAt, this.imageSeed],
      );
    } catch (err) {
      // Partial unique index game_sessions_one_live_per_campaign: another
      // session for this campaign is already ACTIVE (a race between two
      // processes/tabs starting a session concurrently) — surface it as the
      // same 409 the in-process controller.busy check already gives.
      if ((err as { code?: string }).code === "23505") {
        throw new SessionOperationError("A recording is already active for this campaign", 409);
      }
      throw err;
    }
    this.dbId = res.rows[0].id;
    this.emitState();
    return dirs;
  }

  /**
   * ADR 0001 §4.1 S1/S3, split out of continueExisting() for F2 (code
   * review): lazy rehydration — a fresh process (restart) or a
   * different pod picking up its first request for an already-live
   * (ACTIVE/DISCONNECTED/PAUSED) session — must load that session's state
   * without necessarily running continueExisting()'s interrupted-chunk
   * reconciliation. That reconciliation assumes "mid-stage chunk =
   * abandoned by a dead process", which only holds when nothing else could
   * still be working it. Defaults to false (don't reconcile) — the safe
   * default for a lazy rehydration, since the caller can't tell by itself
   * whether another pod/worker is still mid-chunk. The caller
   * (ensureSessionLoaded in index.ts) opts in explicitly only on
   * JOBS_BACKEND=inline, where whatever was processing this session died
   * with this same process, so today's self-host restart recovery (a
   * retryable chunk on next load) is preserved. On JOBS_BACKEND=pgboss a
   * worker elsewhere may be mid-chunk *right now* — this is F2's race, and
   * reconciling here would mark that chunk FAILED out from under it.
   * Reconcile only on an explicit "Continue" from the DM
   * (continueExisting()), which is the one place a human has actually
   * decided the old attempt is abandoned. Doesn't claim/force lifecycle
   * (the row is already ACTIVE/DISCONNECTED/PAUSED — that's how
   * findActiveSession() found it) and doesn't end any other row — this is
   * not superseding anything, just loading in what's already live.
   */
  async rehydrate(campaignId: string, id: string, opts?: { reconcile?: boolean }): Promise<{ dirs: SessionDirs }> {
    const dirs = sessionDirs(this.campaignsDir, campaignId, id);
    this.dirs = dirs;
    const row = await this.pool.query<{ id: number }>(
      `SELECT id FROM game_sessions WHERE campaign_id = $1 AND slug = $2`,
      [campaignId, id],
    );
    const found = row.rows[0];
    if (!found) throw new Error(`Unknown session: ${campaignId}/${id}`);
    await this.loadSessionRow(found.id, campaignId, { reconcileInterruptedChunks: opts?.reconcile ?? false });
    return { dirs };
  }

  /**
   * Loads a session from Postgres and makes it the active one, ready to keep
   * recording — used both for the user-initiated "Continue" of a past
   * (ENDED) session, and to rehydrate the currently ACTIVE session into a
   * fresh process's memory after a restart or on a replica that never had
   * it loaded (ADR 0001 §4.1's S1/S3: process memory must not be the only
   * place recording state lives). The lifecycle UPDATE is idempotent for the
   * latter case (ACTIVE -> ACTIVE) and only conflicts with the partial
   * unique index when a *different* session is genuinely active already.
   */
  async continueExisting(campaignId: string, id: string): Promise<{ dirs: SessionDirs; nextChunkIndex: number }> {
    const dirs = sessionDirs(this.campaignsDir, campaignId, id);
    await this.endActiveRow(campaignId, "superseded by continuing a different session", id);
    let claimed: { id: number } | undefined;
    try {
      const claimRes = await this.pool.query<{ id: number }>(
        `UPDATE game_sessions SET lifecycle = 'ACTIVE', ended_at = NULL, end_reason = NULL, updated_at = now()
         WHERE campaign_id = $1 AND slug = $2 RETURNING id`,
        [campaignId, id],
      );
      claimed = claimRes.rows[0];
    } catch (err) {
      if ((err as { code?: string }).code === "23505") {
        throw new SessionOperationError("Another session is already active for this campaign", 409);
      }
      throw err;
    }
    if (!claimed) throw new Error(`Unknown session: ${campaignId}/${id}`);

    this.dirs = dirs;
    await this.loadSessionRow(claimed.id, campaignId, { lifecycleOverride: "ACTIVE", reconcileInterruptedChunks: true });
    // requirement 5: the DM continuing a past session should
    // see it noted in this session's own activity log, not just inferred
    // from ended_at flipping back to null. Awaited so continueExisting()
    // doesn't return with this write still in flight — a caller that reads
    // or writes the row immediately after (tests, another pod) must not
    // race a pending log persist.
    this.log("Session resumed");
    await this.flush();
    return { dirs, nextChunkIndex: this.chunkOrder.length };
  }

  /**
   * Populates this instance's fields from `game_sessions`/`chunks` by db id
   * and emits "state" — the read half shared by continueExisting() (which
   * first claims the row ACTIVE) and refreshFromDb() (a same-session
   * re-read with no claim, see its own doc comment). `lifecycleOverride`
   * mirrors what continueExisting() forces onto the just-claimed row so a
   * caller doesn't have to re-query for it.
   */
  private async loadSessionRow(dbId: number, campaignId: string, opts?: { lifecycleOverride?: "ACTIVE"; reconcileInterruptedChunks?: boolean; suppressNotify?: boolean }): Promise<void> {
    const sessionRes = await this.pool.query<GameSessionRow>(
      `SELECT id, campaign_id, slug, name, initial_description, carryover, carryover_context, style_preset_id, style_custom_text, language, chunk_duration_seconds, current_scene, last_summary, previous_image_key, previous_image_description, test_mode, logs, created_at, updated_at, lifecycle, recording, paused_at, last_heartbeat_at, image_seed, recording_started_at, recorded_seconds
       FROM game_sessions WHERE id = $1`,
      [dbId],
    );
    const row = sessionRes.rows[0];
    if (!row) throw new Error(`Unknown session: ${campaignId}/${dbId}`);

    this.id = row.slug;
    this.dbId = row.id;
    this.campaignId = campaignId;
    this.createdAt = new Date(row.created_at).toISOString();
    this.name = row.name ?? undefined;
    this.initialDescription = row.initial_description ?? undefined;
    this.carryover = row.carryover ?? undefined;
    this.carryoverContext = row.carryover_context ?? undefined;
    this.stylePresetId = row.style_preset_id ?? undefined;
    this.styleCustomText = row.style_custom_text ?? undefined;
    this.language = row.language ?? undefined;
    this.testMode = row.test_mode ?? false;
    this.chunkDurationSeconds = row.chunk_duration_seconds;
    this.lifecycle = opts?.lifecycleOverride ?? row.lifecycle;
    this.endReason = undefined;
    // recording/pausedAt reflect whatever the row held before this call (a
    // crash mid-recording leaves recording=true, exactly what a fresh
    // process rehydrating an ACTIVE session needs to see); an explicit
    // "Continue" of a past ENDED session always finds recording=false here,
    // since stopSession()/endSession() clears it before lifecycle flips.
    this.recording = row.recording;
    this.pausedAt = row.paused_at ?? undefined;
    this.lastHeartbeatAt = row.last_heartbeat_at ?? undefined;
    this.imageSeed = row.image_seed !== null ? Number(row.image_seed) : undefined;
    this.recordingStartedAt = row.recording_started_at ? new Date(row.recording_started_at).toISOString() : undefined;
    this.recordedSeconds = row.recorded_seconds ?? 0;
    // F6: same reasoning as startNew() — don't carry a stale elapsed value
    // from whatever this session showed the last time it was active.
    this.chunkElapsedSeconds = 0;
    this.chunks = new Map();
    this.chunkOrder = [];

    const chunksRes = await this.pool.query<ChunkRow>(
      `SELECT index, audio_key, transcript_key, image_key, status, error, analysis, skip_reason, composed_image_prompt, started_at, completed_at, recap_caption, recap_caption_language, recap_caption_generated_at, off_topic, speaker_attribution
       FROM chunks WHERE session_id = $1 ORDER BY index ASC`,
      [row.id],
    );
    // A chunk persisted mid-stage (PENDING/TRANSCRIBING/ANALYZING/GENERATING_IMAGE)
    // means the process exited before RecordingController's in-memory queue could
    // finish it (e.g. a restart) — there is no queue to resume it from anymore, so
    // mark it FAILED to surface the existing retry-pill affordance instead of
    // leaving it stuck forever with no route back to completion. Only run this
    // reconciliation on the actual rehydration path (continueExisting) — a
    // NOTIFY-triggered refreshFromDb() on another live pod must never flip a
    // chunk another pod is still actively processing to FAILED underneath it.
    let interruptedCount = 0;
    for (const chunkRow of chunksRes.rows) {
      const chunk = chunkRowToRecord(this.campaignsDir, chunkRow);
      if (chunk.transcriptPath && !chunk.transcript) {
        chunk.transcript = await withReadableFile(this.objectStore, this.campaignsDir, chunk.transcriptPath, (localPath) => readFile(localPath, "utf-8")).catch(() => undefined);
      }
      if (opts?.reconcileInterruptedChunks && chunk.status !== "DONE" && chunk.status !== "FAILED") {
        chunk.status = "FAILED";
        chunk.error = "Interrupted before finishing (e.g. a service restart) — click to retry.";
        interruptedCount++;
        await this.persistChunkRow(chunk);
      }
      this.chunks.set(chunk.id, chunk);
      this.chunkOrder.push(chunk.id);
    }
    this.currentScene = row.current_scene ? normalizeSceneState(row.current_scene) : undefined;
    this.lastSummary = row.last_summary ?? undefined;
    this.previousImagePath = row.previous_image_key ? pathForKey(this.campaignsDir, row.previous_image_key) : undefined;
    this.previousImageDescription = row.previous_image_description ?? undefined;
    this.currentImageUrl = this.previousImagePath
      ? mediaUrl(campaignId, this.id, `images/${path.basename(this.previousImagePath)}`)
      : undefined;
    // We don't persist which exact chunk index last promoted scene/image state,
    // so treat everything already on disk as "settled": the highest chunk
    // index seen so far becomes the floor a retry must clear before it's
    // allowed to overwrite current scene/image state again (see setScene()/
    // setCurrentImage()). This can't be exactly right for a chunk that gets
    // retried before ever having its own turn, but it always errs toward
    // protecting already-displayed state from being rewound by an old retry.
    const maxIndex = chunksRes.rows.length ? Math.max(...chunksRes.rows.map((c) => c.index)) : undefined;
    this.lastSceneChunkIndex = this.currentScene ? maxIndex : undefined;
    this.lastImageChunkIndex = this.previousImagePath ? maxIndex : undefined;
    this.imageGenStatus = this.currentImageUrl ? "COMPLETE" : "IDLE";
    this.logs = row.logs ?? [];
    if (interruptedCount > 0) {
      this.logs.push({
        time: new Date().toISOString(),
        message: `Recovered ${interruptedCount} chunk(s) left unfinished by an earlier interruption — marked for retry.`,
        level: "warn",
      });
      if (this.logs.length > MAX_LOGS) this.logs.shift();
      await this.updateSessionRow();
    }
    this.errors = [];

    this.emitState({ suppressNotify: opts?.suppressNotify });
  }

  /**
   * ADR 0001 §5: re-reads this session's row (and its chunks) from Postgres
   * and re-emits "state" — called when this pod receives a cross-replica
   * `pg_notify` for a session it already has an instance for, so the write
   * made on whichever pod actually handled the request reaches this pod's
   * own SSE subscribers too. Unlike continueExisting(), this never claims
   * the row (no lifecycle write) and never re-NOTIFYs (see emitState's
   * suppressNotify doc comment) — it is a read-only mirror refresh. A
   * no-op if this pod has no dbId yet for the campaign (nothing local is
   * subscribed to refresh, since /events always calls ensureSessionLoaded
   * first — see index.ts).
   */
  async refreshFromDb(): Promise<void> {
    if (!this.dbId || !this.campaignId) return;
    await this.loadSessionRow(this.dbId, this.campaignId, { suppressNotify: true });
  }

  /**
   * ADR 0001 card 3 step 3: worker-pod facade. Builds a scratch
   * `SessionManager` from Postgres for a session that is (or may be) ACTIVE
   * on a *different* pod's registry, so a `chunk.process` pg-boss job can
   * run `processChunk()` against real session state (`getPreviousImage()`,
   * `getContextForChunk()`, etc — all in-process reads over this instance's
   * loaded chunk/scene fields) without needing that other pod's live
   * `SessionManager` instance. Same read-only shape as `refreshFromDb()`
   * (no lifecycle claim, no interrupted-chunk reconciliation — this pod is
   * not taking ownership, just borrowing a consistent snapshot to work
   * from) but for a fresh instance instead of refreshing an existing one.
   * Writes made through the returned instance (`persist()`/`emitState()`)
   * still land in Postgres and still `pg_notify` `scenekiln_events` (ADR
   * §5, already merged) — whichever pod holds the SSE subscribers for this
   * campaign picks them up through its own `EventBus`/`handleRemoteSessionState`,
   * exactly as if another *pod's* SessionManager had made the write.
   */
  static async loadForProcessing(pool: pg.Pool, campaignsDir: string, campaignId: string, sessionDbId: number, podId?: string, objectStore?: ObjectStore): Promise<SessionManager> {
    const session = new SessionManager(pool, campaignsDir, 0, undefined, podId, objectStore);
    // F1: this instance only ever runs one chunk.process job against a
    // snapshot read here — it must not write back lifecycle/recording/etc
    // state that may have changed (DM stop, pause, heartbeat) on whichever
    // pod actually owns the session while this job was in flight. See
    // processingOnly's doc comment and updateSessionRow()'s branch on it.
    session.processingOnly = true;
    await session.loadSessionRow(sessionDbId, campaignId, { suppressNotify: true });
    // loadSessionRow() only populates row/chunk fields (it's shared with
    // refreshFromDb(), which never needs `dirs` — the pod already has it
    // from whichever call first loaded the session). continueExisting()/
    // startNew() set `dirs` themselves before/while loading; this entry
    // point has no such prior call, so it must derive it the same way
    // sessionDirs() always has: from campaignsDir/campaignId/slug.
    session.dirs = sessionDirs(campaignsDir, campaignId, session.id!);
    return session;
  }

  // --- name / initial description ------------------------------------------

  getName(): string | undefined {
    return this.name;
  }

  setName(name: string) {
    this.name = name;
    this.persist();
    this.emitState();
  }

  getInitialDescription(): string | undefined {
    return this.initialDescription;
  }

  getCarryoverContext(): string | undefined {
    return this.carryoverContext;
  }

  getCarryover(): string | undefined {
    return this.carryover;
  }

  getLanguage(): string | undefined {
    return this.language;
  }

  setInitialDescription(text: string) {
    this.initialDescription = text;
    this.persist();
    this.emitState();
  }

  getStyleSelection() {
    return { stylePresetId: this.stylePresetId, styleCustomText: this.styleCustomText };
  }

  /** `null` clears a field back to "unset" (falls through to the campaign's style — see resolveStyle()); `undefined` leaves it untouched. */
  setStyleSelection(patch: { stylePresetId?: string | null; styleCustomText?: string | null }) {
    if (patch.stylePresetId !== undefined) this.stylePresetId = patch.stylePresetId ?? undefined;
    if (patch.styleCustomText !== undefined) this.styleCustomText = patch.styleCustomText ?? undefined;
    this.persist();
    this.emitState();
  }

  // --- logging -------------------------------------------------------

  log(message: string, level: LogEntry["level"] = "info") {
    const entry: LogEntry = { time: new Date().toISOString(), message, level };
    this.logs.push(entry);
    if (this.logs.length > MAX_LOGS) this.logs.shift();
    if (this.processingOnly) this.pendingLogAppends.push(entry);
    if (level === "error") {
      this.errors.push(`[${entry.time}] ${message}`);
      if (this.errors.length > MAX_ERRORS) this.errors.shift();
    }
    // eslint-disable-next-line no-console
    console.log(`[${new Date().toLocaleTimeString()}] ${message}`);
    this.persist();
    this.emitState();
  }

  // --- status ----------------------------------------------------------

  setStatus(status: SessionStatus) {
    // F13: mark the start of a new processing stage, or clear it when leaving
    // one, so the snapshot can report how long the current stage has run.
    const wasProcessingStage = ["TRANSCRIBING", "ANALYZING", "GENERATING_IMAGE"].includes(this.status);
    const isProcessingStage = ["TRANSCRIBING", "ANALYZING", "GENERATING_IMAGE"].includes(status);
    this.status = status;
    if (!isProcessingStage) {
      this.stageStartedAt = undefined;
    } else if (!wasProcessingStage) {
      this.stageStartedAt = new Date().toISOString();
    }
    this.emitState();
  }

  /** Set by RecordingController, which owns the actual processing queue — surfaced in the snapshot for F13 backlog visibility. */
  setQueueDepth(depth: number) {
    if (this.queueDepth === depth) return;
    this.queueDepth = depth;
    this.emitState();
  }

  /** Set by RecordingController when entering/leaving PAUSED, so the snapshot can report a running "Paused Xm" duration. */
  setPausedAt(pausedAt: string | undefined) {
    this.pausedAt = pausedAt;
    this.persist();
    this.emitState();
  }

  setRecording(recording: boolean) {
    this.recording = recording;
    this.persist();
    this.emitState();
  }

  /** Stamped once, the first time recording actually begins for this session — idempotent so a later pause/resume cycle doesn't reset "session start time" (the session list shows this, not createdAt, which can predate the DM actually hitting Record). */
  markRecordingStarted() {
    if (this.recordingStartedAt) return;
    this.recordingStartedAt = new Date().toISOString();
    this.persist();
  }

  /** Adds elapsed recorded time (excluding pauses) to the running total — called by RecordingController at each pause/stop boundary. Feeds both the session list's duration label and the watchdog's 12h ceiling (lifecycle-config.ts). recorded_seconds is an INTEGER column: round here so a float slipping in doesn't error the write. */
  addRecordedSeconds(seconds: number) {
    if (seconds <= 0) return;
    this.recordedSeconds += Math.round(seconds);
    this.persist();
  }

  /**
   * ADR 0001 §4.1: flips this session's row to ENDED once recording has
   * genuinely stopped (index.ts stopSession(), after RecordingController's
   * timers/queue are already drained) — without this a stopped-but-not-yet-
   * superseded session would sit ACTIVE in Postgres indefinitely, which is
   * exactly the row a deploy-safety check (or another replica's restart)
   * reads to decide whether a recording is in progress.
   */
  endSession(reason: string) {
    this.lifecycle = "ENDED";
    this.recording = false;
    this.pausedAt = undefined;
    this.endReason = reason;
    this.carryover = buildCarryoverText({
      currentScene: this.currentScene,
      lastSummary: this.lastSummary,
      recentStories: this.chunkOrder.slice(-CARRYOVER_CHUNK_COUNT)
        .map((id) => this.chunks.get(id)?.analysis?.story)
        .filter((story): story is NonNullable<typeof story> => !!story),
      recentSummaries: this.chunkOrder
        .slice(-CARRYOVER_CHUNK_COUNT)
        .map((id) => this.chunks.get(id)?.analysis?.summary)
        .filter((s): s is string => !!s),
    });
    this.persist();
    this.emitState();
  }

  /** ADR 0001 §4.1: persists the heartbeat timestamp so a rehydrating process (after a restart, or a different replica) sees how fresh the recording is, not just whatever the last process's in-memory timer knew. (DB-01): this runs every few seconds while recording, so it writes only the two columns it owns instead of the full-row updateSessionRow() — a heartbeat must never rewrite `logs`/scene/state from a possibly stale in-memory copy (the same window F1 in describes). */
  setHeartbeatAt(at: string) {
    this.lastHeartbeatAt = at;
    // A processing-only scratch instance holds a stale read of the live
    // session's heartbeat (see processingOnly's doc comment) and never owns
    // the recording, so it must not write it.
    if (!this.dbId || !this.id || !this.campaignId || this.processingOnly) return;
    this.schedule(async () => {
      await this.pool.query(
        "UPDATE game_sessions SET last_heartbeat_at = $2, updated_at = now() WHERE id = $1",
        [this.dbId, at],
      );
    });
  }

  /**
   * Re-checks this session's row against a lifecycle flip that happened via
   * the DB-backed session-watchdog job (not through this process's own
   * endSession() call) — e.g. a DISCONNECTED session hit the 10-minute
   * timeout and was flipped to ENDED by the watchdog cron while this
   * process's in-memory state still says ACTIVE/DISCONNECTED/PAUSED. Called
   * from index.ts's ensureSessionLoaded() on every mutating recording
   * request when sessionLifecycleEnabled is on, so the very next
   * heartbeat/chunk-upload/poll observes the flip instead of continuing to
   * think recording is live.
   *
   * UX-B1: also syncs a live ACTIVE<->DISCONNECTED flip, not just the
   * terminal ENDED one. With lifecycleWatchdogOwnsDisconnect on, this
   * process's own RecordingController never observes a lost heartbeat (that
   * timer is deliberately unarmed — see its constructor doc) — only the DB
   * watchdog job's direct SQL UPDATE does, 20s after the last heartbeat
   * (HEARTBEAT_GRACE_SECONDS in session-watchdog-job.ts). Before this sync
   * existed, this.lifecycle stayed "ACTIVE" in memory for the full 10-minute
   * DISCONNECTED->ENDED ceiling, so a GM hitting Resume right after a tab
   * close was refused "Already recording" (RecordingController.heartbeatArmed
   * never cleared) until that ceiling finally ended the session outright.
   * Syncing DISCONNECTED in means a resume attempt observes it (via this
   * same ensureSessionLoaded() call, immediately before beginRecording())
   * and is allowed through within the 20s grace window instead of 10
   * minutes. `recording`/`pausedAt` are left untouched for DISCONNECTED —
   * the session is still considered mid-recording during the grace window,
   * same as it always was; only `lifecycle` (read by SessionLifecycleBanner
   * and now by beginRecording()'s duplicate-call guard) was out of sync.
   *
   * Returns true when any observed value changed from this process's
   * in-memory state, false otherwise (nothing to apply, or already ENDED
   * here so there is nothing further to sync).
   */
  async syncLifecycleFromDb(onEnded?: () => void): Promise<boolean> {
    if (!this.dbId || this.lifecycle === "ENDED") return false;
    const res = await this.pool.query<{ lifecycle: "ACTIVE" | "DISCONNECTED" | "PAUSED" | "ENDED"; end_reason: string | null }>(
      `SELECT lifecycle, end_reason FROM game_sessions WHERE id = $1`,
      [this.dbId],
    );
    const row = res.rows[0];
    if (!row || row.lifecycle === this.lifecycle) return false;
    if (row.lifecycle === "ENDED") {
      this.lifecycle = "ENDED";
      this.recording = false;
      this.pausedAt = undefined;
      this.endReason = row.end_reason ?? "ended by session watchdog";
      onEnded?.();
      this.emitState();
      return true;
    }
    // ACTIVE<->DISCONNECTED (the watchdog's own PAUSED transition is driven
    // through this process's resumeRecording()/pauseRecording(), which
    // already keep `this.lifecycle` current — see those methods).
    this.lifecycle = row.lifecycle;
    this.emitState();
    return true;
  }

  setChunkElapsedSeconds(seconds: number) {
    this.chunkElapsedSeconds = seconds;
    this.emitState();
  }

  // --- chunks ------------------------------------------------------------

  createChunk(index: number, audioPath: string): ChunkRecord {
    const id = chunkIdForIndex(index);
    const record: ChunkRecord = {
      id,
      index,
      audioPath,
      status: "PENDING",
      startedAt: new Date().toISOString(),
    };
    this.chunks.set(id, record);
    this.chunkOrder.push(id);
    this.persistChunk(record);
    this.emitState();
    return record;
  }

  /**
   * Atomically allocates the next chunk index for this session in Postgres.
   * Replaces a pod-local counter (which let two web pods serving the same
   * session assign the same index to different uploads — see migration
   * 0050's comment) with one UPDATE ... RETURNING per upload, serialized by
   * the row itself regardless of which pod issues it.
   */
  async allocateChunkIndex(): Promise<number> {
    if (!this.dbId) throw new Error("Cannot allocate a chunk index without an active persisted session");
    const res = await withRetry(
      () => this.pool.query<{ idx: number }>(
        `UPDATE game_sessions SET next_chunk_index = next_chunk_index + 1 WHERE id = $1 RETURNING next_chunk_index - 1 AS idx`,
        [this.dbId],
      ),
      { onError: (err, attempt) => console.error(`[session ${this.id}] chunk index allocation failed (attempt ${attempt}):`, err), sleep: this.retrySleep },
    );
    return res.rows[0].idx;
  }

  /** Claims a client upload id in Postgres before any paid processing begins. */
  async claimChunk(index: number, audioPath: string, localId: string): Promise<{ chunkId: string; created: boolean }> {
    if (!this.dbId) throw new Error("Cannot claim a chunk without an active persisted session");
    const startedAt = new Date().toISOString();
    const inserted = await withRetry(
      () => this.pool.query<{ index: number }>(
        `INSERT INTO chunks (session_id, index, local_id, audio_key, status, started_at)
         VALUES ($1, $2, $3, $4, 'PENDING', $5)
         ON CONFLICT (session_id, local_id) DO NOTHING
         RETURNING index`,
        [this.dbId, index, localId, this.keyFor(audioPath), startedAt],
      ),
      { onError: (err, attempt) => console.error(`[session ${this.id}] chunk claim failed (attempt ${attempt}):`, err), sleep: this.retrySleep },
    );
    const row = inserted.rows[0];
    if (!row) {
      const existing = await this.pool.query<{ index: number }>(
        "SELECT index FROM chunks WHERE session_id = $1 AND local_id = $2",
        [this.dbId, localId],
      );
      const existingIndex = existing.rows[0]?.index;
      if (existingIndex === undefined) throw new Error("Chunk claim conflict without a persisted chunk");
      return { chunkId: chunkIdForIndex(existingIndex), created: false };
    }

    const record: ChunkRecord = {
      id: chunkIdForIndex(row.index),
      index: row.index,
      audioPath,
      status: "PENDING",
      startedAt,
    };
    this.chunks.set(record.id, record);
    this.chunkOrder.push(record.id);
    this.emitState();
    return { chunkId: record.id, created: true };
  }

  async findChunkIdByLocalId(localId: string): Promise<string | undefined> {
    if (!this.dbId) return undefined;
    const result = await this.pool.query<{ index: number }>(
      "SELECT index FROM chunks WHERE session_id = $1 AND local_id = $2",
      [this.dbId, localId],
    );
    const index = result.rows[0]?.index;
    return index === undefined ? undefined : chunkIdForIndex(index);
  }

  updateChunk(id: string, patch: Partial<ChunkRecord>) {
    const existing = this.chunks.get(id);
    if (!existing) return;
    Object.assign(existing, patch);
    this.persistChunk(existing);
    this.emitState();
  }

  getChunk(id: string): ChunkRecord | undefined {
    return this.chunks.get(id);
  }

  /**
   * Card 4 (session lifecycle) step 5: chunk outcomes (skipReason/offTopic)
   * since the last resume/pause boundary, in processing order — the slice
   * shouldAutoPause() (src/session/lifecycle-config.ts) scans. Excludes
   * chunks from before the most recent resumeAutoPauseScan() call so an old
   * streak from before a Continue never immediately re-triggers the rule.
   */
  getChunkOutcomesSinceAutoPauseBoundary(): { skipReason?: string; offTopic?: boolean }[] {
    const from = this.autoPauseScanFromChunkIndex ?? 0;
    return this.chunkOrder
      .map((id) => this.chunks.get(id)!)
      .filter((c) => c.index >= from)
      .map((c) => ({ skipReason: c.skipReason, offTopic: c.offTopic }));
  }

  /** Advances the auto-pause scan boundary past every chunk seen so far — called on startNew()/continueExisting()/resumeRecording() so a stale silent/off-topic streak from before this point never re-triggers. */
  resumeAutoPauseScan() {
    this.autoPauseScanFromChunkIndex = this.chunkOrder.length;
  }

  /**
   * Background-triggered pause distinct from the DM's own pauseRecording()
   * (RecordingController): the auto-pause rule (2 consecutive silent chunks
   * or 3 consecutive off-topic ones) transitions ACTIVE -> PAUSED with a
   * distinguishable reason, never straight to ENDED — the existing 2-hour
   * PAUSED ceiling (session-watchdog-job.ts) takes it from there if nobody
   * comes back. Written directly via pool (not scheduled through persist())
   * since it must land immediately, not on the next debounced flush, and
   * mirrors it into in-memory state so this process's own snapshot() agrees
   * with what Postgres now says. A no-op if the session isn't ACTIVE/live
   * recording (e.g. already paused, disconnected, or ended) since the rule
   * only ever applies to a forgotten *live* recording.
   */
  async autoPauseForgottenRecording(reason: string): Promise<boolean> {
    if (!this.dbId || this.lifecycle !== "ACTIVE" || !this.recording) return false;
    const result = await this.pool.query(
      `UPDATE game_sessions SET lifecycle = 'PAUSED', recording = true, paused_at = now(), updated_at = now()
       WHERE id = $1 AND lifecycle = 'ACTIVE'`,
      [this.dbId],
    );
    if ((result.rowCount ?? 0) === 0) return false;
    this.lifecycle = "PAUSED";
    this.setPausedAt(new Date().toISOString());
    this.setStatus("PAUSED");
    this.log(`Recording auto-paused: ${reason}`, "warn");
    return true;
  }

  /** Position of a chunk within processing order (chunkOrder), or -1 if unknown. Used to tell a normal newest-chunk process from a historical retry. */
  getChunkOrderIndex(id: string): number {
    return this.chunkOrder.indexOf(id);
  }

  getChunkOrderLength(): number {
    return this.chunkOrder.length;
  }

  // --- scene / image state ------------------------------------------------

  /**
   * Promotes a chunk's analysis into the live "current scene" only if that
   * chunk isn't older than whichever chunk last won this race — otherwise a
   * retry of an old failure (which necessarily runs after newer chunks have
   * already advanced the story) would rewind live state back in time and
   * disagree with what the TV/DM have already moved past. A stale result is
   * still recorded on the chunk itself by the caller (chunk-processor); this
   * only guards what becomes "now".
   */
  setScene(scene: SceneAnalysis["current_scene"], summary: string, chunkIndex?: number) {
    if (chunkIndex !== undefined && this.lastSceneChunkIndex !== undefined && chunkIndex < this.lastSceneChunkIndex) {
      return;
    }
    if (chunkIndex !== undefined) this.lastSceneChunkIndex = chunkIndex;
    this.currentScene = scene;
    this.lastSummary = summary;
    this.persist();
    this.emitState();
  }

  setImageGenStatus(status: ImageGenStatus) {
    this.imageGenStatus = status;
    this.emitState();
  }

  /** Same historical-retry protection as setScene() — see its doc comment. */
  setCurrentImage(imageUrl: string, imagePath: string, description: string, chunkIndex?: number) {
    if (chunkIndex !== undefined && this.lastImageChunkIndex !== undefined && chunkIndex < this.lastImageChunkIndex) {
      return;
    }
    if (chunkIndex !== undefined) this.lastImageChunkIndex = chunkIndex;
    this.currentImageUrl = imageUrl;
    this.previousImagePath = imagePath;
    this.previousImageDescription = description;
    this.persist();
    this.emitState();
  }

  getPreviousImage(): { path: string; description?: string } | undefined {
    if (!this.previousImagePath) return undefined;
    return { path: this.previousImagePath, description: this.previousImageDescription };
  }

  /**
   * Predecessor context for analyzing/retrying a specific chunk — walks
   * backwards from its position in chunkOrder to the nearest earlier chunk
   * that actually produced a scene/image, rather than always grounding
   * against whatever the *live* current scene/image happen to be right now.
   * This matters for retries: an old chunk being retried after later chunks
   * already succeeded must be analyzed against what came immediately before
   * it chronologically, not against the story's current (much later) state.
   * Falls back to the live current scene/image for the normal case of
   * processing the newest chunk in order (no earlier chunk update needed).
   */
  getContextForChunk(chunkId: string): { previousScene?: SceneAnalysis["current_scene"]; previousImageDescription?: string } {
    const position = this.chunkOrder.indexOf(chunkId);
    if (position <= 0) {
      // First chunk, or unknown id (defensive) — no predecessor chunk exists.
      return position === 0 ? {} : { previousScene: this.currentScene, previousImageDescription: this.previousImageDescription };
    }
    for (let i = position - 1; i >= 0; i--) {
      const candidate = this.chunks.get(this.chunkOrder[i]);
      if (candidate?.analysis) {
        return {
          previousScene: candidate.analysis.current_scene,
          previousImageDescription: candidate.imagePath ? candidate.analysis.image_prompt : this.previousImageDescription,
        };
      }
    }
    // No earlier chunk has an analysis yet (e.g. all still pending/failed) — nothing to ground on.
    return {};
  }

  getCurrentScene() {
    return this.currentScene;
  }

  /**
   * Per-roster-name count of consecutive recent frames (most recent first,
   * stopping at the first frame where that name had a face or wasn't
   * present) that found the name in the background — feeds
   * src/llm/focal-rotation.ts's computeFocalPriority so the "at most N
   * faces" cap (settings.focalCapEnabled) doesn't leave
   * the same person out of frame indefinitely. Only ever consulted when the
   * flag is on; walks backward from `chunkId`'s own position, same
   * historical-retry-safe pattern as getDrySpellContext.
   */
  getBackgroundStreaks(chunkId: string, rosterNames: string[]): Record<string, number> {
    const position = this.chunkOrder.indexOf(chunkId);
    const streaks: Record<string, number> = {};
    if (position < 0) return streaks;
    const settled = new Set<string>();
    for (let i = position - 1; i >= 0 && settled.size < rosterNames.length; i--) {
      const candidate = this.chunks.get(this.chunkOrder[i]);
      const actions = candidate?.analysis?.character_actions;
      if (!actions) continue; // no image generated for this frame — doesn't count as a face or a background turn
      for (const name of rosterNames) {
        if (settled.has(name)) continue;
        const entry = actions.find((a) => a.name === name);
        if (!entry) continue; // wasn't present that frame — doesn't break or extend the streak
        if (entry.position && entry.position !== "background") {
          settled.add(name); // had a face recently — streak is 0 (never incremented)
        } else {
          streaks[name] = (streaks[name] ?? 0) + 1;
        }
      }
    }
    return streaks;
  }

  /**
   * Dry-spell numbers for the analyst's generate_image decision, derived from
   * the chunk records that precede `chunkId` in processing order — never from
   * the live tail — so a historical retry sees the gap that existed at its own
   * moment, not the one that exists now. The reference point is the chunk's
   * own startedAt (when its audio arrived); the last image's time is that
   * chunk's completedAt (fallback: startedAt). Works after a restart too,
   * since imagePath/analysis/completedAt are persisted per chunk.
   */
  getDrySpellContext(chunkId: string): DrySpellContext {
    const position = this.chunkOrder.indexOf(chunkId);
    const chunk = this.chunks.get(chunkId);
    const out: DrySpellContext = { consecutiveNoImageDecisions: 0, recentNoImageReasons: [] };
    if (position < 0 || !chunk) return out;

    const reasons: string[] = [];
    for (let i = position - 1; i >= 0; i--) {
      const candidate = this.chunks.get(this.chunkOrder[i]);
      if (!candidate?.analysis) continue; // never analysed (failed transcription / pending) — carries no decision
      if (candidate.imagePath) {
        const at = Date.parse(candidate.completedAt ?? candidate.startedAt);
        const ref = Date.parse(chunk.startedAt);
        if (Number.isFinite(at) && Number.isFinite(ref)) {
          out.minutesSinceLastImage = Math.max(0, Math.round((ref - at) / 60_000));
        }
        break;
      }
      // Analysed but no picture on the TV from it: a "no" decision, or a
      // "yes" whose generation failed — either way the screen didn't change.
      out.consecutiveNoImageDecisions++;
      if (candidate.analysis.reason) {
        reasons.push(candidate.analysis.generate_image ? `${candidate.analysis.reason} (image requested but generation failed)` : candidate.analysis.reason);
      }
    }
    out.recentNoImageReasons = reasons.slice(0, 3).reverse();
    return out;
  }

  // --- snapshot / events ---------------------------------------------------

  snapshot(): SessionStateSnapshot {
    return {
      sessionId: this.id,
      campaignId: this.campaignId,
      name: this.name,
      initialDescription: this.initialDescription,
      stylePresetId: this.stylePresetId,
      styleCustomText: this.styleCustomText,
      status: this.status,
      recording: this.recording,
      currentChunkElapsedSeconds: this.chunkElapsedSeconds,
      chunkDurationSeconds: this.chunkDurationSeconds,
      lastProcessedChunkId: [...this.chunkOrder].reverse().find((id) => this.chunks.get(id)?.status === "DONE"),
      currentScene: this.currentScene,
      lastSummary: this.lastSummary,
      imageGenStatus: this.imageGenStatus,
      currentImageUrl: this.currentImageUrl,
      errors: this.errors,
      logs: this.logs,
      stageStartedAt: this.stageStartedAt,
      queueDepth: this.queueDepth,
      pausedAt: this.pausedAt,
      testMode: this.testMode || undefined,
      lifecycle: this.lifecycle !== "ENDED" ? this.lifecycle : undefined,
      chunks: this.chunkOrder.map((id) => {
        const c = this.chunks.get(id)!;
        return { id: c.id, index: c.index, status: c.status, error: c.error, reason: c.analysis?.reason ?? c.skipReason };
      }),
    };
  }

  private emitState(opts?: { suppressNotify?: boolean }) {
    this.emit("state", this.snapshot());
    // ADR 0001 §5: fire-and-forget cross-replica fan-out — never awaited, so
    // a slow/failed NOTIFY can't add latency or throw into any of the many
    // synchronous call sites above. Guarded by dbId/campaignId: nothing to
    // tell other pods about before a session is actually persisted (e.g.
    // the constructor's initial IDLE snapshot, or after deleteSession()).
    // suppressNotify: refreshFromDb() (itself triggered by an incoming
    // NOTIFY) must not re-notify — that would ping-pong the same change
    // between every pod's LISTEN client forever.
    if (!opts?.suppressNotify && this.dbId && this.campaignId) {
      void notify(this.pool, { type: "session.state", campaignId: this.campaignId, sessionId: this.dbId, originPodId: this.podId ?? "" });
    }
  }
  /** Waits for the most recently triggered DB write to finish. Mainly for tests. */
  async flush(): Promise<void> {
    await this.lastWrite;
  }

  /** Chains a DB write onto the previous one (so concurrent calls can't complete out of order and leave a stale row as the final content) and retries it with backoff — see the class doc comment's DB-write reliability contract. A write that still fails after retries is logged and swallowed, never thrown, so a DB outage can't crash the caller. */
  private schedule(fn: () => Promise<void>) {
    this.lastWrite = this.lastWrite.then(() => withRetry(fn, {
      onError: (err, attempt) => console.error(`[session ${this.id}] DB write failed (attempt ${attempt}):`, err),
      sleep: this.retrySleep,
    })).catch((err) => {
      // eslint-disable-next-line no-console
      console.error(`[session ${this.id}] DB write permanently failed after retries:`, err);
    });
  }

  private async updateSessionRow(): Promise<void> {
    if (!this.dbId) return;
    // F1: the processing-only scratch instance must never write
    // lifecycle/recording/paused_at/ended_at/end_reason/heartbeat — those
    // belong to whichever live SessionManager (web pod / inline queue) owns
    // the session's actual recording state, and this instance's own copy of
    // them is a stale read from whenever loadForProcessing() ran (see the
    // processingOnly field's doc comment). Only the pipeline columns this
    // instance's processChunk() call actually produces are written, plus a
    // JSONB append (not overwrite) of any new log lines.
    if (this.processingOnly) {
      const appends = this.pendingLogAppends;
      this.pendingLogAppends = [];
      await this.pool.query(
        `UPDATE game_sessions SET
           current_scene = $2, last_summary = $3, previous_image_key = $4,
           previous_image_description = $5, carryover = $6, carryover_context = $7,
           logs = (CASE WHEN $8::jsonb = '[]'::jsonb THEN logs ELSE (COALESCE(logs, '[]'::jsonb) || $8::jsonb) END), updated_at = now()
         WHERE id = $1`,
        [
          this.dbId,
          this.currentScene ? JSON.stringify(this.currentScene) : null,
          this.lastSummary ?? null,
          this.previousImagePath ? this.keyFor(this.previousImagePath) : null,
          this.previousImageDescription ?? null,
          this.carryover ?? null,
          this.carryoverContext ?? null,
          JSON.stringify(appends),
        ],
      );
      return;
    }
    await this.pool.query(
      `UPDATE game_sessions SET
         name = $2, initial_description = $3, carryover = $18, carryover_context = $19, style_preset_id = $4, style_custom_text = $5, language = $6,
         current_scene = $7, last_summary = $8, previous_image_key = $9,
         previous_image_description = $10, logs = $11, lifecycle = $12, recording = $13, paused_at = $14,
         last_heartbeat_at = $15, ended_at = $16, end_reason = $17, recording_started_at = $20, recorded_seconds = $21, updated_at = now()
       WHERE id = $1`,
      [
        this.dbId,
        this.name ?? null,
        this.initialDescription ?? null,
        this.stylePresetId ?? null,
        this.styleCustomText ?? null,
        this.language ?? null,
        this.currentScene ? JSON.stringify(this.currentScene) : null,
        this.lastSummary ?? null,
        this.previousImagePath ? this.keyFor(this.previousImagePath) : null,
        this.previousImageDescription ?? null,
        JSON.stringify(this.logs),
        this.lifecycle,
        this.recording,
        this.pausedAt ?? null,
        this.lastHeartbeatAt ?? null,
        this.lifecycle === "ENDED" ? new Date().toISOString() : null,
        this.endReason ?? null,
        this.carryover ?? null,
        this.carryoverContext ?? null,
        this.recordingStartedAt ?? null,
        this.recordedSeconds,
      ],
    );
  }

  private persist() {
    if (!this.id || !this.dbId || !this.campaignId) return;
    this.schedule(() => this.updateSessionRow());
  }

  private async persistChunkRow(record: ChunkRecord): Promise<void> {
    if (!this.dbId) return;
    await this.pool.query(
      `INSERT INTO chunks (session_id, index, audio_key, transcript_key, image_key, status, error, analysis, skip_reason, composed_image_prompt, started_at, completed_at, recap_caption, recap_caption_language, recap_caption_generated_at, off_topic, speaker_attribution)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
       ON CONFLICT (session_id, index) DO UPDATE SET
         audio_key = $3, transcript_key = $4, image_key = $5, status = $6, error = $7, analysis = $8, skip_reason = $9, composed_image_prompt = $10, completed_at = $12, recap_caption = $13, recap_caption_language = $14, recap_caption_generated_at = $15, off_topic = $16, speaker_attribution = $17`,
      [
        this.dbId,
        record.index,
        record.audioPath ? this.keyFor(record.audioPath) : null,
        record.transcriptPath ? this.keyFor(record.transcriptPath) : null,
        record.imagePath ? this.keyFor(record.imagePath) : null,
        record.status,
        record.error ?? null,
        record.analysis ? JSON.stringify(record.analysis) : null,
        record.skipReason ?? null,
        record.composedImagePrompt ?? null,
        record.startedAt,
        record.completedAt ?? null,
        record.recapCaption ?? null,
        record.recapCaptionLanguage ?? null,
        record.recapCaptionGeneratedAt ?? null,
        record.offTopic ?? false,
        record.speakerAttribution ? JSON.stringify(record.speakerAttribution) : null,
      ],
    );
  }

  private persistChunk(record: ChunkRecord) {
    if (!this.dbId) return;
    this.schedule(() => this.persistChunkRow(record));
  }
}

/**
 * Registry of live SessionManager instances, one per campaign, keyed by
 * campaignId. Replaces the old single process-wide SessionManager (see
 * platform-architecture.md §3): a SessionManager's in-memory state — active
 * session id, chunks, current scene, recording flag — was previously shared
 * by every campaign on the server, so two campaigns recording at the same
 * time saw and interrupted each other's session. Each campaign now gets its
 * own isolated instance, created lazily on first access.
 */
export class SessionRegistry {
  private readonly sessions = new Map<string, SessionManager>();

  constructor(
    private readonly pool: pg.Pool,
    private readonly campaignsDir: string,
    private readonly defaultChunkDurationSeconds: number,
    /** ADR 0001 §5: passed through to every SessionManager this registry creates — see SessionManager's own field doc comment. */
    private readonly podId?: string,
    /** ADR 0001 card 6: passed through to every SessionManager this registry creates, so transcript rehydration (loadSessionRow) reads through the store under STORAGE_DRIVER=s3 exactly as loadForProcessing()'s scratch instances do. */
    private readonly objectStore?: ObjectStore,
  ) {}

  /** Returns the campaign's SessionManager, creating it on first access. The same instance is reused for the campaign's lifetime so SSE subscribers and REST reads stay coherent. */
  get(campaignId: string): SessionManager {
    let session = this.sessions.get(campaignId);
    if (!session) {
      session = new SessionManager(this.pool, this.campaignsDir, this.defaultChunkDurationSeconds, undefined, this.podId, this.objectStore);
      this.sessions.set(campaignId, session);
    }
    return session;
  }

  /** Read-only lookup that never creates an entry — for callers that only care whether a campaign happens to have a live session right now (e.g. the paused-badge check on session-detail reads). */
  peek(campaignId: string): SessionManager | undefined {
    return this.sessions.get(campaignId);
  }

  /**
   * ADR 0001 §5: called by the process's EventBus handler when a
   * cross-replica `session.state` NOTIFY arrives from another pod. Only
   * refreshes a campaign this pod already has an instance for (a pod with
   * nobody subscribed has nothing to refresh — its next /events connection
   * calls ensureSessionLoaded, which reads fresh from DB anyway) and only
   * when the sessionId matches what this pod currently has loaded (a
   * NOTIFY for a session this pod already superseded — e.g. it just
   * started a new one for the same campaign — must not overwrite the
   * newer local state with the older row).
   */
  handleRemoteSessionState(campaignId: string, dbSessionId: number): void {
    const session = this.sessions.get(campaignId);
    if (!session || session.dbSessionId !== dbSessionId) return;
    void session.refreshFromDb().catch((err) => console.error(`[events] refreshFromDb failed for campaign ${campaignId}:`, err));
  }

  /** campaignIds with a live, still-open session (startNew()/continueExisting() ran, deleteSession() hasn't) — the set maxActiveSessionsPerAccount counts against, regardless of RECORDING/PAUSED/etc sub-status. */
  activeCampaignIds(): string[] {
    return [...this.sessions.entries()].filter(([, session]) => session.sessionId !== undefined && session.lifecycleState !== "ENDED").map(([campaignId]) => campaignId);
  }

  /** Test/back-compat hook: installs an already-constructed SessionManager for a campaign instead of letting get() create one. */
  preload(campaignId: string, session: SessionManager) {
    this.sessions.set(campaignId, session);
  }

  /**
   * Drops a campaign's SessionManager once it has no active session and
   * nobody is listening for its state events — otherwise every campaign
   * ever opened would keep an instance alive forever. Safe to call after
   * any operation that could produce either condition (session end, SSE
   * disconnect); a no-op if the campaign still has state worth keeping.
   */
  evictIfIdle(campaignId: string) {
    const session = this.sessions.get(campaignId);
    if (!session) return;
    if ((session.sessionId === undefined || session.lifecycleState === "ENDED") && session.listenerCount("state") === 0) {
      this.sessions.delete(campaignId);
    }
  }

  /** Legacy unscoped /tv support: the first campaign (if any) with a live active session — best-effort only, since "the" active session is no longer a well-defined global concept. */
  findActive(): { campaignId: string; sessionId: string } | undefined {
    for (const [campaignId, session] of this.sessions) {
      if (session.sessionId && session.lifecycleState !== "ENDED") return { campaignId, sessionId: session.sessionId };
    }
    return undefined;
  }
}
