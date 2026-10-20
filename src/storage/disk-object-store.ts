import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ObjectStore } from "./object-store.js";

/**
 * Keys map straight onto `<root>/<key>`. Existing campaign-manager.ts paths
 * (e.g. `data/campaigns/001-campaign/campaign-photo.jpg`) are already
 * relative to the repo root, so migrating a caller means passing the
 * project root as `root` and its old relative path as the key unchanged —
 * no path rewriting, no data movement (§4 of the data-layer design).
 */
export class DiskObjectStore implements ObjectStore {
  constructor(private readonly root: string) {}

  /** Rejects `..`/absolute keys so a caller can never escape `root` onto the host filesystem. */
  private resolveKey(key: string): string {
    const resolved = path.resolve(this.root, key);
    if (resolved !== this.root && !resolved.startsWith(this.root + path.sep)) {
      throw new Error(`Object key escapes storage root: ${key}`);
    }
    return resolved;
  }

  async putObject(key: string, data: Buffer | Readable, _contentType: string): Promise<void> {
    const target = this.resolveKey(key);
    await mkdir(path.dirname(target), { recursive: true });
    const source = Buffer.isBuffer(data) ? Readable.from(data) : data;
    await pipeline(source, createWriteStream(target));
  }

  /**
   * No signing needed locally — the key IS the path under the `/media`
   * mount. Not yet wired to an actual Express route (see
   * create-object-store.ts) — this only documents the URL shape a future
   * route must serve.
   */
  async getObjectUrl(key: string): Promise<string> {
    return `/media/${key}`;
  }

  async getObjectStream(key: string): Promise<Readable> {
    const target = this.resolveKey(key);
    await stat(target); // surfaces ENOENT here rather than on first read
    return createReadStream(target);
  }

  async deleteObject(key: string): Promise<void> {
    await rm(this.resolveKey(key), { force: true });
  }

  /** Recursively lists keys (relative to `root`, POSIX-separated) under `prefix`. Used by campaign export (ADR §2 S17) — narrower than the shared ObjectStore interface, see ListableObjectStore. */
  async listObjects(prefix: string): Promise<string[]> {
    const startDir = this.resolveKey(prefix);
    const keys: string[] = [];
    async function walk(dir: string): Promise<void> {
      const entries = await readdir(dir, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => (err.code === "ENOENT" ? [] : Promise.reject(err)));
      for (const entry of entries) {
        const absolute = path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(absolute);
        else if (entry.isFile()) keys.push(absolute);
      }
    }
    await walk(startDir);
    return keys.map((absolute) => path.relative(this.root, absolute).split(path.sep).join("/"));
  }
}
