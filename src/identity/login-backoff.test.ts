import { test } from "node:test";
import assert from "node:assert/strict";
import { LoginBackoff } from "./login-backoff.js";

// Memory-backend tests (the default when no backend arg is passed) — no pool
// needed, since LoginBackoff falls back to its in-process Map when
// constructed without one. See login-backoff-db.test.ts for the "db" path.

test("a fresh key may attempt immediately", async () => {
  const backoff = new LoginBackoff();
  assert.equal(await backoff.retryAfterSeconds("k1"), 0);
});

test("failures impose a growing delay, capped, and a success clears it", async () => {
  const backoff = new LoginBackoff();
  await backoff.recordFailure("k2");
  const after1 = await backoff.retryAfterSeconds("k2");
  assert.ok(after1 >= 1 && after1 <= 1, `1st failure should block ~1s, got ${after1}`);

  await backoff.recordFailure("k2");
  const after2 = await backoff.retryAfterSeconds("k2");
  assert.ok(after2 >= 2, `2nd failure should roughly double the delay, got ${after2}`);

  await backoff.recordSuccess("k2");
  assert.equal(await backoff.retryAfterSeconds("k2"), 0, "a success clears the backoff entirely");
});

test("distinct keys (e.g. by-IP vs by-email) are tracked independently", async () => {
  const backoff = new LoginBackoff();
  await backoff.recordFailure("ip:1.2.3.4");
  assert.ok((await backoff.retryAfterSeconds("ip:1.2.3.4")) > 0);
  assert.equal(await backoff.retryAfterSeconds("email:a@b.com"), 0, "an unrelated key is unaffected");
});

test("the delay is capped at MAX_DELAY_MS even after many failures", async () => {
  const backoff = new LoginBackoff();
  for (let i = 0; i < 20; i++) await backoff.recordFailure("k3");
  const remaining = await backoff.retryAfterSeconds("k3");
  assert.ok(remaining <= 300, `expected the cap (5 minutes = 300s), got ${remaining}`);
});
