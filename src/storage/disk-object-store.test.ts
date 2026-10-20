import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { DiskObjectStore } from "./disk-object-store.js";

async function withTempRoot(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "scenekiln-objectstore-"));
  try {
    await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("DiskObjectStore round-trip: put -> getObjectUrl -> stream download -> delete", async () => {
  await withTempRoot(async (root) => {
    const store = new DiskObjectStore(root);
    const key = "campaigns/001-campaign/campaign-photo.jpg";
    const payload = Buffer.from("fake-jpeg-bytes");

    await store.putObject(key, payload, "image/jpeg");
    assert.equal(await readFile(path.join(root, key), "utf-8"), payload.toString("utf-8"));

    const url = await store.getObjectUrl(key);
    assert.equal(url, `/media/${key}`);

    const stream = await store.getObjectStream(key);
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk as Buffer);
    assert.equal(Buffer.concat(chunks).toString("utf-8"), payload.toString("utf-8"));

    await store.deleteObject(key);
    await assert.rejects(() => store.getObjectStream(key), /ENOENT/);
  });
});

test("DiskObjectStore.putObject accepts a Readable, not just a Buffer", async () => {
  await withTempRoot(async (root) => {
    const store = new DiskObjectStore(root);
    await store.putObject("readable.txt", Readable.from(Buffer.from("stream-source")), "text/plain");
    assert.equal(await readFile(path.join(root, "readable.txt"), "utf-8"), "stream-source");
  });
});

test("DiskObjectStore.deleteObject on a missing key is a no-op, not an error", async () => {
  await withTempRoot(async (root) => {
    const store = new DiskObjectStore(root);
    await assert.doesNotReject(() => store.deleteObject("never-existed.bin"));
  });
});

test("DiskObjectStore rejects keys that would escape the storage root", async () => {
  await withTempRoot(async (root) => {
    const store = new DiskObjectStore(root);
    await assert.rejects(() => store.putObject("../escape.txt", Buffer.from("x"), "text/plain"), /escapes storage root/);
    await assert.rejects(() => store.putObject("../../escape", Buffer.from("x"), "text/plain"), /escapes storage root/);
  });
});
