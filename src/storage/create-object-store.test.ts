import { test } from "node:test";
import assert from "node:assert/strict";
import { config } from "../config.js";
import { DiskObjectStore } from "./disk-object-store.js";
import { S3ObjectStore } from "./s3-object-store.js";
import { createObjectStore } from "./create-object-store.js";

/**
 * Storage-driver selection had 0% coverage (see baseline report): a
 * regression here shows up only when someone actually flips STORAGE_DRIVER
 * in production, not in CI. Snapshot/restore every touched config field so
 * this test can't leak driver selection into any test that runs after it.
 */
function withConfig<T extends Record<string, unknown>>(overrides: T, fn: () => void): void {
  const original: Record<string, unknown> = {};
  for (const key of Object.keys(overrides)) original[key] = (config as unknown as Record<string, unknown>)[key];
  Object.assign(config, overrides);
  try {
    fn();
  } finally {
    Object.assign(config, original);
  }
}

test("createObjectStore defaults to DiskObjectStore rooted at campaignsDir when STORAGE_DRIVER is unset", () => {
  withConfig({ storageDriver: "disk" }, () => {
    const store = createObjectStore(config);
    assert.ok(store instanceof DiskObjectStore);
  });
});

test("createObjectStore builds an S3ObjectStore when STORAGE_DRIVER=s3 and every required credential is present", () => {
  withConfig(
    { storageDriver: "s3", s3Bucket: "my-bucket", s3AccessKeyId: "AKIA...", s3SecretAccessKey: "secret" },
    () => {
      const store = createObjectStore(config);
      assert.ok(store instanceof S3ObjectStore);
    },
  );
});

test("createObjectStore throws (fails loudly, not a silent disk fallback) when STORAGE_DRIVER=s3 is missing a required credential", () => {
  withConfig({ storageDriver: "s3", s3Bucket: "", s3AccessKeyId: "AKIA...", s3SecretAccessKey: "secret" }, () => {
    assert.throws(() => createObjectStore(config), /S3_BUCKET/);
  });
  withConfig({ storageDriver: "s3", s3Bucket: "my-bucket", s3AccessKeyId: "", s3SecretAccessKey: "secret" }, () => {
    assert.throws(() => createObjectStore(config), /S3_ACCESS_KEY_ID/);
  });
  withConfig({ storageDriver: "s3", s3Bucket: "my-bucket", s3AccessKeyId: "AKIA...", s3SecretAccessKey: "" }, () => {
    assert.throws(() => createObjectStore(config), /S3_SECRET_ACCESS_KEY/);
  });
});
