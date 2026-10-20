import type { Readable } from "node:stream";

/**
 * §4 of the unified data-layer design
 * (the operator's data-layer design note, not in this repository). One interface,
 * two implementations, selected by STORAGE_DRIVER — nothing that stores a
 * file cares which one is active. Keys are opaque strings; both
 * implementations accept the existing `data/campaigns/...`-style relative
 * paths already used by campaign-manager.ts unchanged, so migrating a
 * caller to this interface never requires renaming its keys.
 */
export interface ObjectStore {
  putObject(key: string, data: Buffer | Readable, contentType: string): Promise<void>;
  /** Resolves to a URL a browser can GET directly. Disk: a stable `/media/<key>` path. S3: a presigned GET, regenerated per call — never persist the returned URL. */
  getObjectUrl(key: string, opts?: { expiresInSeconds?: number }): Promise<string>;
  getObjectStream(key: string): Promise<Readable>;
  /** No-op (not an error) when the key does not exist — callers already treat delete as best-effort cleanup. */
  deleteObject(key: string): Promise<void>;
}
