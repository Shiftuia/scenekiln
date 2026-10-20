import { test } from "node:test";
import assert from "node:assert/strict";
import { LoginBackoff } from "./login-backoff.js";
import { testPool } from "../testing/test-db.js";

test("backend: 'db': two LoginBackoff instances sharing a pool enforce one combined backoff — the cross-pod behaviour the memory backend cannot give", async () => {
  const pool = await testPool();
  const podA = new LoginBackoff(pool, "db");
  const podB = new LoginBackoff(pool, "db");
  const key = "email:shared@example.com";

  assert.equal(await podB.retryAfterSeconds(key), 0);
  await podA.recordFailure(key);
  const seenByB = await podB.retryAfterSeconds(key);
  assert.ok(seenByB > 0, "pod B sees the failure pod A recorded, via the shared DB row");

  await podB.recordSuccess(key);
  assert.equal(await podA.retryAfterSeconds(key), 0, "pod A sees pod B's success clear the row");
});

test("backend: 'db': distinct keys don't collide in the shared table", async () => {
  const pool = await testPool();
  const backoff = new LoginBackoff(pool);
  await backoff.recordFailure("ip:9.9.9.9");
  assert.ok((await backoff.retryAfterSeconds("ip:9.9.9.9")) > 0);
  assert.equal(await backoff.retryAfterSeconds("email:untouched@example.com"), 0);
});
