import type pg from "pg";
import type { PgBoss } from "pg-boss";
import { SessionManager, findLateChunkSession, SessionOperationError } from "./session-manager.js";
import { writeAndClaimChunk } from "./chunk-ingest.js";
import { processChunk } from "../pipeline/chunk-processor.js";
import { withSessionLock, LOCK_NOT_ACQUIRED } from "../jobs/session-lock.js";
import { enqueueChunkProcess, canEnqueueChunkProcess } from "../jobs/chunk-process-job.js";
import type { ChunkProcessorStaticDeps } from "./recording-controller.js";
import type { ProcessRole } from "../config.js";

export interface LateChunkUploadDeps {
  pool: pg.Pool;
  campaignsDir: string;
  podId?: string;
  objectStore?: import("../storage/object-store.js").ObjectStore;
  boss?: PgBoss;
  role: ProcessRole;
  chunkProcessPortable: boolean;
  getProcessorDeps: () => ChunkProcessorStaticDeps;
}

/**
 * Writes and processes a chunk against an already-ENDED session that isn't
 * (and won't become) any controller's active session — no
 * RecordingController queue exists for it, so this inlines the same
 * write-then-process sequence RecordingController.uploadChunk/drainQueue do,
 * against a scratch SessionManager (SessionManager.loadForProcessing, the
 * same entry point chunk-process-job.ts uses for cross-pod jobs).
 * withSessionLock guards the inline-process branch the same way the pg-boss
 * job handler does, since nothing here serializes two late chunks landing
 * for the same old session back to back the way the controller's
 * single-threaded drain queue would.
 */
export async function uploadChunkToEndedSession(
  deps: LateChunkUploadDeps,
  campaignId: string,
  oldSessionId: string,
  oldSessionDbId: number,
  buffer: Buffer,
  contentType?: string,
  localId?: string,
): Promise<{ chunkId: string; sessionId: string }> {
  const scratch = await SessionManager.loadForProcessing(deps.pool, deps.campaignsDir, campaignId, oldSessionDbId, deps.podId, deps.objectStore);
  const index = await scratch.allocateChunkIndex();
  const claimed = await writeAndClaimChunk(scratch, index, buffer, contentType, localId, { objectStore: deps.objectStore, campaignsDir: deps.campaignsDir });
  if (!claimed.created) {
    const existing = scratch.getChunk(claimed.chunkId);
    if (existing && existing.status === "DONE") {
      return { chunkId: claimed.chunkId, sessionId: oldSessionId };
    }
  } else {
    scratch.log(`Late-arriving audio chunk accepted into ended session ${oldSessionId}: ${claimed.chunkId}`);
  }
  await scratch.flush();
  const chunk = scratch.getChunk(claimed.chunkId)!;
  if (deps.boss && canEnqueueChunkProcess(deps.role, deps.chunkProcessPortable)) {
    await enqueueChunkProcess(deps.boss, { campaignId, sessionDbId: oldSessionDbId, chunkIndex: chunk.index });
  } else {
    let ran: unknown = LOCK_NOT_ACQUIRED;
    for (let attempt = 0; attempt < 5; attempt++) {
      ran = await withSessionLock(deps.pool, oldSessionDbId, async () => {
        await processChunk({ ...deps.getProcessorDeps(), session: scratch, dirs: scratch.activeDirs! }, chunk);
        await scratch.flush();
      });
      if (ran !== LOCK_NOT_ACQUIRED) break;
      await new Promise((r) => setTimeout(r, 100 * (attempt + 1)));
    }
    if (ran === LOCK_NOT_ACQUIRED) {
      scratch.log(`Late chunk ${chunk.id} deferred — session ${oldSessionId} is locked by another run`, "warn");
      throw new SessionOperationError("Session is locked by another operation, please retry", 503);
    }
  }
  return { chunkId: chunk.id, sessionId: oldSessionId };
}

/**
 * Entry point for index.ts's `uploadChunk`: given a chunk addressed to a
 * session id that is NOT the campaign's currently active one, decides
 * accept-into-old-session vs terminal 410 (see findLateChunkSession's doc
 * comment for the window/soft-delete rules) and, on acceptance, runs the
 * actual write+process. Callers must already have checked that the id
 * doesn't match the active session before calling this — it never re-checks
 * that itself.
 */
export async function handleLateChunkUpload(
  deps: LateChunkUploadDeps,
  campaignId: string,
  sessionId: string,
  windowMinutes: number,
  buffer: Buffer,
  contentType?: string,
  localId?: string,
): Promise<{ chunkId: string; sessionId: string }> {
  const late = await findLateChunkSession(deps.pool, campaignId, sessionId, windowMinutes);
  if (late === "gone") throw new SessionOperationError("This session has ended and no longer accepts uploads.", 410);
  return uploadChunkToEndedSession(deps, campaignId, sessionId, late.id, buffer, contentType, localId);
}
