import { test } from "node:test";
import assert from "node:assert/strict";
import type { config as ConfigType } from "./config.js";
import { validateStartupConfig, StartupConfigError } from "./startup-checks.js";

/** Only the fields validateStartupConfig() reads; a real config object has many more. */
function cfg(overrides: Partial<typeof ConfigType>): typeof ConfigType {
  return {
    deploymentMode: "self-host",
    storageDriver: "disk",
    allowDiskInHosted: false,
    s3Bucket: "",
    s3AccessKeyId: "",
    s3SecretAccessKey: "",
    role: "all",
    ...overrides,
  } as typeof ConfigType;
}

test("validateStartupConfig refuses hosted+disk without the opt-in flag", () => {
  assert.throws(
    () => validateStartupConfig(cfg({ deploymentMode: "hosted", storageDriver: "disk" })),
    StartupConfigError,
  );
});

test("validateStartupConfig allows hosted+disk when ALLOW_DISK_IN_HOSTED is set", () => {
  assert.doesNotThrow(() => validateStartupConfig(cfg({ deploymentMode: "hosted", storageDriver: "disk", allowDiskInHosted: true })));
});

test("validateStartupConfig allows self-host+disk unconditionally", () => {
  assert.doesNotThrow(() => validateStartupConfig(cfg({ deploymentMode: "self-host", storageDriver: "disk" })));
});

test("validateStartupConfig refuses hosted+s3 missing credentials", () => {
  assert.throws(
    () => validateStartupConfig(cfg({ deploymentMode: "hosted", storageDriver: "s3" })),
    StartupConfigError,
  );
});

test("validateStartupConfig allows hosted+s3 with full credentials", () => {
  assert.doesNotThrow(() =>
    validateStartupConfig(cfg({ deploymentMode: "hosted", storageDriver: "s3", s3Bucket: "b", s3AccessKeyId: "a", s3SecretAccessKey: "s" })),
  );
});

test("validateStartupConfig does not throw for ROLE=worker on self-host (advanced but allowed)", () => {
  assert.doesNotThrow(() => validateStartupConfig(cfg({ role: "worker", deploymentMode: "self-host" })));
});
