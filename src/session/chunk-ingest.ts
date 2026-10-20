import path from "node:path";
import type { SessionManager } from "./session-manager.js";
import { SessionOperationError } from "./session-manager.js";
import type { ObjectStore } from "../storage/object-store.js";

/** Extracted so both the normal (active-session) upload path in RecordingController and the late-chunk path (index.ts's uploadChunkToEndedSession) pick the same file extension for the same Content-Type. */
export function extensionForAudioMimeType(mime: string | undefined): string | undefined {
  switch ((mime ?? "").split(";")[0].trim().toLowerCase()) {
    case "audio/webm": return "webm";
    case "audio/ogg": return "ogg";
  }
}

/**
 * Writes one chunk's audio bytes and claims/creates its DB row against
 * `session` at the given (already-decided) index — the part of
 * RecordingController.uploadChunk that has nothing to do with the *active*
 * session's queue/heartbeat bookkeeping, so it's reusable as-is for a late
 * chunk landing against a scratch SessionManager for an already-ENDED
 * session still inside its grace window (see index.ts's
 * uploadChunkToEndedSession). Callers must do the localId dedup check
 * themselves *before* calling this (so they can skip incrementing/reserving
 * an index on a dedup hit) — see RecordingController.uploadChunk for the
 * pattern.
 */
export async function writeAndClaimChunk(
  session: SessionManager,
  index: number,
  buffer: Buffer,
  contentType: string | undefined,
  localId: string | undefined,
  opts: { objectStore?: ObjectStore; campaignsDir?: string },
): Promise<{ chunkId: string; created: boolean }> {
  const dirs = session.activeDirs;
  if (!dirs) throw new Error("writeAndClaimChunk: session has no activeDirs");
  const ext = extensionForAudioMimeType(contentType);
  if (!ext) throw new SessionOperationError("Unsupported audio Content-Type", 415);
  const chunkId = `chunk-${String(index + 1).padStart(3, "0")}`;
  const finalPath = path.join(dirs.audio, `${chunkId}.${ext}`);
  // Same ordering as the original inline body: audio bytes land before any DB write.
  if (opts.objectStore && opts.campaignsDir) {
    const key = path.relative(opts.campaignsDir, finalPath).split(path.sep).join("/");
    await opts.objectStore.putObject(key, buffer, contentType ?? "application/octet-stream");
  } else {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(finalPath, buffer);
  }
  return localId
    ? await session.claimChunk(index, finalPath, localId)
    : { chunkId: session.createChunk(index, finalPath).id, created: true };
}
