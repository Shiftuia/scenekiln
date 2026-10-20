import { test } from "node:test";
import assert from "node:assert/strict";
import { S3ObjectStore } from "./s3-object-store.js";

/**
 * Requires a running S3-compatible endpoint (MinIO in CI/local dev — see
 * the task's verification notes). Skips instead of failing when the env
 * vars aren't set, so `npm test` stays green without Docker running; the
 * round-trip itself is exercised against a real MinIO container, never
 * mocked (task requirement: no fake network calls for this one).
 */
const endpoint = process.env.TEST_S3_ENDPOINT;
const bucket = process.env.TEST_S3_BUCKET;
const accessKeyId = process.env.TEST_S3_ACCESS_KEY_ID;
const secretAccessKey = process.env.TEST_S3_SECRET_ACCESS_KEY;
const skip = !endpoint || !bucket || !accessKeyId || !secretAccessKey;

test("S3ObjectStore round-trip: put -> presigned getObjectUrl -> HTTP download -> delete", { skip: skip ? "set TEST_S3_ENDPOINT/TEST_S3_BUCKET/TEST_S3_ACCESS_KEY_ID/TEST_S3_SECRET_ACCESS_KEY (a MinIO instance) to run" : false }, async () => {
  const store = new S3ObjectStore({ bucket: bucket!, endpoint, accessKeyId: accessKeyId!, secretAccessKey: secretAccessKey!, forcePathStyle: true, region: "us-east-1" });
  const key = `test/${Date.now()}-object.txt`;
  const payload = Buffer.from("round-trip-payload");

  await store.putObject(key, payload, "text/plain");

  const url = await store.getObjectUrl(key, { expiresInSeconds: 60 });
  assert.match(url, /^http/);
  assert.match(url, /X-Amz-Signature=/); // real presigned GET, not a bare key echoed back

  const res = await fetch(url);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), payload.toString("utf-8"));

  const stream = await store.getObjectStream(key);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  assert.equal(Buffer.concat(chunks).toString("utf-8"), payload.toString("utf-8"));

  await store.deleteObject(key);
  const expiredCheck = await store.getObjectUrl(key, { expiresInSeconds: 60 });
  const afterDelete = await fetch(expiredCheck);
  assert.equal(afterDelete.status, 404); // object gone after delete
});

test("S3ObjectStore presigned URL expires after its TTL", { skip: skip ? "set TEST_S3_* env vars (a MinIO instance) to run" : false }, async () => {
  const store = new S3ObjectStore({ bucket: bucket!, endpoint, accessKeyId: accessKeyId!, secretAccessKey: secretAccessKey!, forcePathStyle: true, region: "us-east-1" });
  const key = `test/${Date.now()}-expiry.txt`;
  await store.putObject(key, Buffer.from("expires-soon"), "text/plain");

  const url = await store.getObjectUrl(key, { expiresInSeconds: 1 });
  await new Promise((resolve) => setTimeout(resolve, 2500));
  const res = await fetch(url);
  assert.equal(res.status, 403); // expired signature is rejected, not silently served

  await store.deleteObject(key);
});
