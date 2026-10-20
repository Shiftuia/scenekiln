import { test } from "node:test";
import assert from "node:assert/strict";
import type { Request } from "express";
import { byAccount, byIp, rateLimiter } from "./rate-limit.js";
import { testPool } from "../testing/test-db.js";

function fakeReq(overrides: Partial<Request> = {}): Request {
  return { ip: "1.2.3.4", socket: { remoteAddress: "1.2.3.4" }, owner: undefined, ...overrides } as unknown as Request;
}

function fakeRes() {
  const state = { status: 200, body: undefined as unknown, headers: {} as Record<string, string> };
  const res = {
    set(name: string, value: string) { state.headers[name] = value; return res; },
    status(code: number) { state.status = code; return res; },
    json(body: unknown) { state.body = body; return res; },
  };
  return { res, state };
}

// These tests exercise the default backend="memory" path (see
// rate-limit-db.test.ts for the backend="db" path); a real pool is still
// passed through since rateLimiter()'s signature requires one, but the
// memory counter never touches it.
test("rateLimiter allows up to max requests in a window, then returns 429 with Retry-After", async () => {
  const pool = await testPool();
  const limit = rateLimiter(pool, { windowMs: 60_000, max: 2, keyFn: byIp, label: "test" });
  const req = fakeReq();

  let next1Called = false;
  await limit(req, fakeRes().res as never, () => { next1Called = true; });
  assert.ok(next1Called, "1st request within max is allowed");

  let next2Called = false;
  await limit(req, fakeRes().res as never, () => { next2Called = true; });
  assert.ok(next2Called, "2nd request (== max) is allowed");

  const { res: res3, state: state3 } = fakeRes();
  let next3Called = false;
  await limit(req, res3 as never, () => { next3Called = true; });
  assert.equal(next3Called, false, "3rd request (> max) is rejected");
  assert.equal(state3.status, 429);
  assert.equal(state3.headers["Retry-After"], "60");
  assert.match((state3.body as { error: string }).error, /test/);
});

test("rateLimiter tracks separate keys independently — one IP's breach doesn't affect another", async () => {
  const pool = await testPool();
  const limit = rateLimiter(pool, { windowMs: 60_000, max: 1, keyFn: byIp, label: "test2" });
  await limit(fakeReq({ ip: "1.1.1.1" }), fakeRes().res as never, () => {});

  const { res: res2, state: state2 } = fakeRes();
  let allowed = false;
  await limit(fakeReq({ ip: "2.2.2.2" }), res2 as never, () => { allowed = true; });
  assert.ok(allowed, "a different IP is not rate-limited by another IP's traffic");
  assert.equal(state2.status, 200);
});

test("rateLimiter skips a request when keyFn returns undefined (e.g. no owner resolved yet)", async () => {
  const pool = await testPool();
  const limit = rateLimiter(pool, { windowMs: 60_000, max: 0, keyFn: byAccount, label: "test3" });
  let called = false;
  await limit(fakeReq({ owner: undefined }), fakeRes().res as never, () => { called = true; });
  assert.ok(called, "an unresolvable key is never limited, even with max=0");
});

test("byAccount reads req.owner.ownerId; byIp falls back to socket.remoteAddress", () => {
  assert.equal(byAccount(fakeReq({ owner: { ownerId: "local" } })), "local");
  assert.equal(byAccount(fakeReq({ owner: undefined })), undefined);
  assert.equal(byIp(fakeReq({ ip: undefined, socket: { remoteAddress: "9.9.9.9" } } as never)), "9.9.9.9");
});
