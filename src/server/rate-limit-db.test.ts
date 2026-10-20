import { test } from "node:test";
import assert from "node:assert/strict";
import type { Request } from "express";
import { byIp, rateLimiter } from "./rate-limit.js";
import { testPool } from "../testing/test-db.js";

function fakeReq(ip: string): Request {
  return { ip, socket: { remoteAddress: ip }, owner: undefined } as unknown as Request;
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

test("backend: 'db': two independent rateLimiter() instances sharing a pool enforce one combined limit — the cross-pod behaviour the memory backend cannot give", async () => {
  const pool = await testPool();
  // Two separately constructed middlewares (as two pods would each build their
  // own in index.ts), same windowMs/max/label so they hash to the same DB row.
  const label = `db-shared-${Date.now()}`;
  const podA = rateLimiter(pool, { windowMs: 60_000, max: 2, keyFn: byIp, label, backend: "db" });
  const podB = rateLimiter(pool, { windowMs: 60_000, max: 2, keyFn: byIp, label, backend: "db" });
  const req = fakeReq("5.5.5.5");

  let calledA1 = false;
  await podA(req, fakeRes().res as never, () => { calledA1 = true; });
  assert.ok(calledA1, "1st hit (pod A) allowed");

  let calledB1 = false;
  await podB(req, fakeRes().res as never, () => { calledB1 = true; });
  assert.ok(calledB1, "2nd hit (pod B) == max, still allowed — the DB row is shared, not per-instance");

  const { res: res3, state: state3 } = fakeRes();
  let calledA2 = false;
  await podA(req, res3 as never, () => { calledA2 = true; });
  assert.equal(calledA2, false, "3rd hit (pod A again) exceeds the shared max and is rejected");
  assert.equal(state3.status, 429);
});

test("backend: 'db': a different IP is tracked independently", async () => {
  const pool = await testPool();
  const label = `db-independent-${Date.now()}`;
  const limit = rateLimiter(pool, { windowMs: 60_000, max: 1, keyFn: byIp, label, backend: "db" });
  await limit(fakeReq("6.6.6.6"), fakeRes().res as never, () => {});

  const { res: res2, state: state2 } = fakeRes();
  let allowed = false;
  await limit(fakeReq("7.7.7.7"), res2 as never, () => { allowed = true; });
  assert.ok(allowed, "a different IP is not limited by another IP's traffic");
  assert.equal(state2.status, 200);
});

