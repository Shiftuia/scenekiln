import type { config as ConfigType } from "../config.js";
import type { ObjectStore } from "./object-store.js";
import { DiskObjectStore } from "./disk-object-store.js";
import { S3ObjectStore } from "./s3-object-store.js";

/**
 * Builds the ObjectStore selected by STORAGE_DRIVER (default "disk"; see
 * config.ts). session-manager.ts/chunk-processor.ts/recording-controller.ts
 * all derive an object-store key as the fs path relative to campaignsDir
 * (see e.g. session-manager's keyFor()/pathForKey()) — the disk driver's
 * root must match campaignsDir exactly, or a key computed one way and
 * resolved back the other would read/write the wrong file.
 */
export function createObjectStore(cfg: typeof ConfigType): ObjectStore {
  if (cfg.storageDriver === "s3") {
    if (!cfg.s3Bucket || !cfg.s3AccessKeyId || !cfg.s3SecretAccessKey) {
      throw new Error("STORAGE_DRIVER=s3 requires S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY");
    }
    return new S3ObjectStore({
      bucket: cfg.s3Bucket,
      endpoint: cfg.s3Endpoint,
      region: cfg.s3Region,
      accessKeyId: cfg.s3AccessKeyId,
      secretAccessKey: cfg.s3SecretAccessKey,
      forcePathStyle: cfg.s3ForcePathStyle,
    });
  }
  return new DiskObjectStore(cfg.campaignsDir);
}
