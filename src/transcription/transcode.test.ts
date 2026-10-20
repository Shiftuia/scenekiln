import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import fs from "node:fs";
import { transcodeToMp3 } from "./transcode.js";

test("transcodeToMp3 aborts and rejects when ffmpeg stalls beyond deadline", async () => {
  const sockPath = `/tmp/test-hang-${Date.now()}.sock`;
  const server = net.createServer(() => {
    // Hangs connection
  });
  await new Promise<void>((resolve) => server.listen(sockPath, resolve));

  try {
    await assert.rejects(
      () => transcodeToMp3(`unix://${sockPath}`, { timeoutMs: 150 }),
      /timed out/i,
    );
  } finally {
    server.close();
    fs.unlink(sockPath, () => undefined);
  }
});
