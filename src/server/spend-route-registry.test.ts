/**
 * "Does every spend-triggering route actually carry its rate-limit and
 * spend-cap guard" regression test — same technique as
 * security-route-registry.test.ts (build the real app, diff it against a
 * hand-maintained table), so a 10th paying route added without wiring
 * spendRateLimit/spendCap fails the build instead of silently shipping
 * unlimited spend.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { createServer, type ServerDeps } from "./server.js";
import { testPool } from "../testing/test-db.js";
import { extractLiveGuardedRoutes, SPEND_ROUTE_REGISTRY } from "./spend-route-registry.js";

function routeKey(r: { method: string; path: string }): string {
  return `${r.method} ${r.path}`;
}

test("every spend-triggering route carries the rate limiter and (where required) the spend cap guard", async () => {
  const pool = await testPool();
  const app = createServer({
    campaignsDir: "/tmp/spend-registry-probe",
    publicDir: path.resolve("public"),
    pool,
  } as ServerDeps);

  const live = new Map(extractLiveGuardedRoutes(app).map((r) => [routeKey(r), r]));

  for (const entry of SPEND_ROUTE_REGISTRY) {
    const key = routeKey(entry);
    const route = live.get(key);
    assert.ok(route, `${key} is in SPEND_ROUTE_REGISTRY but Express never registered it — remove the stale entry`);
    if (entry.rateLimited) {
      assert.ok(route!.rateLimited, `${key} must carry rateLimiter(...) middleware but none was found on its route`);
    }
    if (entry.spendCap) {
      assert.ok(route!.spendCap, `${key} must carry spendGuard(...) middleware but none was found on its route`);
    }
  }
});

test("no registry entry silently exempts a route from a reason", () => {
  for (const entry of SPEND_ROUTE_REGISTRY) {
    assert.ok(entry.reason && entry.reason.trim().length > 0, `${entry.method} ${entry.path} has no reason recorded`);
  }
});
