import type { config as ConfigType } from "./config.js";

/** Thrown by validateStartupConfig() — index.ts logs .message and exits 1, deliberately with no stack trace noise (this is a config mistake, not a bug). */
export class StartupConfigError extends Error {}

/**
 * ADR 0001 §6 startup checks: fail fast with a one-line message rather than
 * booting into a state that silently drops data or under-enforces auth.
 * Called once at boot (index.ts), before anything touches Postgres or the
 * ObjectStore.
 */
export function validateStartupConfig(cfg: typeof ConfigType): void {
  if (cfg.deploymentMode === "hosted" && cfg.storageDriver === "disk" && !cfg.allowDiskInHosted) {
    throw new StartupConfigError(
      "DEPLOYMENT_MODE=hosted with STORAGE_DRIVER=disk refuses to start: a second replica cannot see this pod's local files. " +
        "Set STORAGE_DRIVER=s3 (S3/R2/MinIO), or set ALLOW_DISK_IN_HOSTED=1 for a deliberate single-replica hosted trial.",
    );
  }
  if (cfg.storageDriver === "s3" && (!cfg.s3Bucket || !cfg.s3AccessKeyId || !cfg.s3SecretAccessKey)) {
    throw new StartupConfigError("STORAGE_DRIVER=s3 requires S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY");
  }
  if (cfg.role === "worker" && cfg.deploymentMode === "self-host") {
    console.warn("[startup] ROLE=worker with DEPLOYMENT_MODE=self-host is an advanced setup (normally ROLE=all for a single self-host container)");
  }
}
