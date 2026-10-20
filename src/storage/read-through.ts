import { createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { ObjectStore } from "./object-store.js";
import { DiskObjectStore } from "./disk-object-store.js";

/**
 * ADR 0001 §2 S15: every consumer of an artifact (transcription, image
 * reference, campaign photo) must be able to run on a pod that never wrote
 * the file — the disk driver's key IS a path under campaignsDir (no data
 * movement needed, so `fn` gets that same path back), but the S3 driver
 * requires actually fetching the bytes into a per-job temp file first. The
 * temp file (and its containing dir) is always removed once `fn` settles,
 * whether it resolves or throws.
 *
 * `objectStore`/`campaignsDir` unset = legacy back-compat path for callers
 * that haven't wired the store yet (mirrors chunk-processor's writeArtifact
 * fallback) — `fn` runs directly against `absPath`.
 */
export async function withReadableFile<T>(
  objectStore: ObjectStore | undefined,
  campaignsDir: string | undefined,
  absPath: string,
  fn: (localPath: string) => Promise<T>,
): Promise<T> {
  if (!objectStore || !campaignsDir || objectStore instanceof DiskObjectStore) {
    return fn(absPath);
  }
  const key = path.relative(campaignsDir, absPath).split(path.sep).join("/");
  const tmpDir = await mkdtemp(path.join(tmpdir(), "scenekiln-obj-"));
  const localPath = path.join(tmpDir, path.basename(absPath) || "object");
  try {
    await pipeline(await objectStore.getObjectStream(key), createWriteStream(localPath));
    return await fn(localPath);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Batch form of withReadableFile for callers that need several artifacts to
 * coexist as local paths for the whole duration of a call (e.g. reference
 * images assembled once, then handed to one generateImage() call) rather
 * than being read one at a time. Every resolved path is a stable local file
 * for the duration of `fn`; all temp dirs are cleaned up once it settles.
 */
export async function withReadableFiles<T, I extends { path: string; mimeType: string }>(
  objectStore: ObjectStore | undefined,
  campaignsDir: string | undefined,
  items: I[],
  fn: (resolved: I[]) => Promise<T>,
): Promise<T> {
  const cleanups: (() => Promise<void>)[] = [];
  try {
    const resolved: I[] = [];
    for (const item of items) {
      if (!objectStore || !campaignsDir || objectStore instanceof DiskObjectStore) {
        resolved.push(item);
        continue;
      }
      const key = path.relative(campaignsDir, item.path).split(path.sep).join("/");
      const tmpDir = await mkdtemp(path.join(tmpdir(), "scenekiln-obj-"));
      cleanups.push(() => rm(tmpDir, { recursive: true, force: true }));
      const localPath = path.join(tmpDir, path.basename(item.path) || "object");
      await pipeline(await objectStore.getObjectStream(key), createWriteStream(localPath));
      resolved.push({ ...item, path: localPath });
    }
    return await fn(resolved);
  } finally {
    await Promise.all(cleanups.map((cleanup) => cleanup()));
  }
}
