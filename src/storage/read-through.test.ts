import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DiskObjectStore } from "./disk-object-store.js";
import { S3ObjectStore } from "./s3-object-store.js";
import { withReadableFile, withReadableFiles } from "./read-through.js";

async function withTempRoot(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "scenekiln-readthrough-"));
  try {
    await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("withReadableFile passes the absolute path through unchanged for DiskObjectStore (no data movement)", async () => {
  await withTempRoot(async (root) => {
    const filePath = path.join(root, "audio.wav");
    await writeFile(filePath, "audio-bytes");
    const store = new DiskObjectStore(root);
    const seen = await withReadableFile(store, root, filePath, async (localPath) => {
      assert.equal(localPath, filePath);
      return readFile(localPath, "utf-8");
    });
    assert.equal(seen, "audio-bytes");
  });
});

test("withReadableFile falls back to the raw path when objectStore/campaignsDir are unset (legacy back-compat)", async () => {
  await withTempRoot(async (root) => {
    const filePath = path.join(root, "audio.wav");
    await writeFile(filePath, "audio-bytes");
    const seen = await withReadableFile(undefined, undefined, filePath, (localPath) => readFile(localPath, "utf-8"));
    assert.equal(seen, "audio-bytes");
  });
});

const endpoint = process.env.TEST_S3_ENDPOINT;
const bucket = process.env.TEST_S3_BUCKET;
const accessKeyId = process.env.TEST_S3_ACCESS_KEY_ID;
const secretAccessKey = process.env.TEST_S3_SECRET_ACCESS_KEY;
const skipS3 = !endpoint || !bucket || !accessKeyId || !secretAccessKey;
const s3SkipMsg = "set TEST_S3_* env vars (a MinIO instance) to run";

test("withReadableFile fetches the object into a temp file for S3ObjectStore, then cleans it up", { skip: skipS3 ? s3SkipMsg : false }, async () => {
  const store = new S3ObjectStore({ bucket: bucket!, endpoint, accessKeyId: accessKeyId!, secretAccessKey: secretAccessKey!, forcePathStyle: true, region: "us-east-1" });
  const campaignsDir = "/app/data/campaigns";
  const key = `test/${Date.now()}-readthrough.txt`;
  await store.putObject(key, Buffer.from("s3-payload"), "text/plain");
  let capturedLocalPath: string | undefined;
  const result = await withReadableFile(store, campaignsDir, path.join(campaignsDir, key), async (localPath) => {
    capturedLocalPath = localPath;
    assert.notEqual(localPath, path.join(campaignsDir, key), "must be a local temp path, not the fabricated campaignsDir path");
    return readFile(localPath, "utf-8");
  });
  assert.equal(result, "s3-payload");
  await assert.rejects(() => stat(capturedLocalPath!), /ENOENT/, "temp file must be removed once fn settles");
  await store.deleteObject(key);
});

test("withReadableFile removes the temp file even when fn throws", { skip: skipS3 ? s3SkipMsg : false }, async () => {
  const store = new S3ObjectStore({ bucket: bucket!, endpoint, accessKeyId: accessKeyId!, secretAccessKey: secretAccessKey!, forcePathStyle: true, region: "us-east-1" });
  const campaignsDir = "/app/data/campaigns";
  const key = `test/${Date.now()}-readthrough-throw.txt`;
  await store.putObject(key, Buffer.from("s3-payload"), "text/plain");
  let capturedLocalPath: string | undefined;
  await assert.rejects(
    () =>
      withReadableFile(store, campaignsDir, path.join(campaignsDir, key), async (localPath) => {
        capturedLocalPath = localPath;
        throw new Error("boom");
      }),
    /boom/,
  );
  await assert.rejects(() => stat(capturedLocalPath!), /ENOENT/);
  await store.deleteObject(key);
});

test("withReadableFiles resolves every reference image to a local path for DiskObjectStore with no data movement", async () => {
  await withTempRoot(async (root) => {
    const { mkdir } = await import("node:fs/promises");
    await mkdir(path.join(root, "refs"), { recursive: true });
    const a = path.join(root, "refs", "a.png");
    const b = path.join(root, "refs", "b.png");
    await writeFile(a, "a-bytes");
    await writeFile(b, "b-bytes");
    const store = new DiskObjectStore(root);
    const result = await withReadableFiles(store, root, [{ path: a, mimeType: "image/png" }, { path: b, mimeType: "image/png" }], async (resolved) => {
      assert.deepEqual(resolved.map((r) => r.path), [a, b]);
      return "ok";
    });
    assert.equal(result, "ok");
  });
});

test("withReadableFiles cleans up every temp dir for S3ObjectStore once fn settles", { skip: skipS3 ? s3SkipMsg : false }, async () => {
  const store = new S3ObjectStore({ bucket: bucket!, endpoint, accessKeyId: accessKeyId!, secretAccessKey: secretAccessKey!, forcePathStyle: true, region: "us-east-1" });
  const campaignsDir = "/app/data/campaigns";
  const keyA = `test/${Date.now()}-a.png`;
  const keyB = `test/${Date.now()}-b.png`;
  await store.putObject(keyA, Buffer.from("a-bytes"), "image/png");
  await store.putObject(keyB, Buffer.from("b-bytes"), "image/png");
  let capturedPaths: string[] = [];
  const result = await withReadableFiles(
    store,
    campaignsDir,
    [{ path: path.join(campaignsDir, keyA), mimeType: "image/png" }, { path: path.join(campaignsDir, keyB), mimeType: "image/png" }],
    async (resolved) => {
      capturedPaths = resolved.map((r) => r.path);
      const contents = await Promise.all(capturedPaths.map((p) => readFile(p, "utf-8")));
      return contents.join(",");
    },
  );
  assert.equal(result, "a-bytes,b-bytes");
  for (const p of capturedPaths) await assert.rejects(() => stat(p), /ENOENT/);
  await store.deleteObject(keyA);
  await store.deleteObject(keyB);
});
