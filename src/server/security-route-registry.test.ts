/**
 * "Does every registered route have a security answer" regression test —
 * the card's central ask. Builds the real app the same way index.ts does
 * (createServer straight off the router, no manually maintained list of
 * URLs) and diffs it against ROUTE_SECURITY_REGISTRY. Fails on ANY drift in
 * either direction: a route that exists in the app but not the registry
 * (someone added an endpoint and forgot the registry — exactly the gap the
 * card exists to close), or a registry entry for a route that no longer
 * exists (stale documentation nobody noticed).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import express from "express";

// Admin routes are part of the app's registered route surface when enabled
// (see config.adminToolsEnabled, default false) — set before server.js's
// config.js import so this registry test sees them and can hold the
// registry to the same "every live route has an entry" standard.
process.env.ADMIN_TOOLS_ENABLED = "true";
const { createServer } = await import("./server.js");
const { extractLiveRoutes, ROUTE_SECURITY_REGISTRY } = await import("./security-route-registry.js");
const { config } = await import("../config.js");
type ServerDeps = import("./server.js").ServerDeps;

function routeKey(r: { method: string; path: string }): string {
  return `${r.method} ${r.path}`;
}

test("every route Express actually registers has an entry in the security registry, and vice versa", () => {
  const deps = {
    campaignsDir: "/tmp/security-registry-probe",
    publicDir: path.resolve("public"),
    auth: { pool: undefined as unknown as import("pg").Pool, mailer: { sendLoginLink: async () => {} } },
    oauth: {
      pool: undefined,
      google: { clientId: "probe-google-client-id", clientSecret: "probe-google-client-secret" },
      github: { clientId: "probe-github-client-id", clientSecret: "probe-github-client-secret" },
      publicBaseUrl: "http://localhost:9004",
    },
  } as unknown as ServerDeps;

  // Deployment-mode-gated routes (pricing: hosted-only /pricing + /api/public/pricing*,
  // self-host-only /api/pricing/estimate) only ever register in one mode at a time —
  // union both mode's live sets so the registry can hold entries for both without
  // either half looking "stale" to whichever mode this process happened to boot in.
  const originalMode = config.deploymentMode;
  let live: Set<string>;
  try {
    config.deploymentMode = "self-host";
    const selfHostLive = extractLiveRoutes(createServer(deps)).map(routeKey);
    config.deploymentMode = "hosted";
    const hostedLive = extractLiveRoutes(createServer(deps)).map(routeKey);
    live = new Set([...selfHostLive, ...hostedLive]);
  } finally {
    config.deploymentMode = originalMode;
  }
  const registered = new Set(ROUTE_SECURITY_REGISTRY.map(routeKey));

  const missingFromRegistry = [...live].filter((r) => !registered.has(r));
  const staleInRegistry = [...registered].filter((r) => !live.has(r));

  assert.deepEqual(
    missingFromRegistry,
    [],
    `New route(s) exist in the app with no entry in ROUTE_SECURITY_REGISTRY (src/server/security-route-registry.ts). ` +
      `Every new route needs an explicit ownership/bodyValidation classification before this test can pass — ` +
      `"it isn't tested yet" must fail loudly, not silently pass. Missing: ${missingFromRegistry.join(", ")}`,
  );
  assert.deepEqual(
    staleInRegistry,
    [],
    `ROUTE_SECURITY_REGISTRY has entries for route(s) that no longer exist in the app — remove them so the registry ` +
      `stays a live map, not stale documentation. Stale: ${staleInRegistry.join(", ")}`,
  );
});

test("no registry entry silently exempts a route from classification — every entry states a reason", () => {
  for (const entry of ROUTE_SECURITY_REGISTRY) {
    assert.ok(
      entry.reason && entry.reason.trim().length > 0,
      `${entry.method} ${entry.path} has no reason recorded for its ownership="${entry.ownership}" classification`,
    );
  }
});

test("route count matches the last known-audited total (canary: forces a human look at a large jump)", () => {
  // Not a hard ceiling — routes are allowed to grow. This just makes a
  // sudden large jump (e.g. an entire new sub-API added without anyone
  // updating the registry) visible as a loud assertion instead of a quiet
  // pass, on top of the exact-diff test above which already blocks any
  // single undocumented route.
  const app = createServer({
    campaignsDir: "/tmp/security-registry-probe-2",
    publicDir: path.resolve("public"),
  } as ServerDeps);
  const count = extractLiveRoutes(app).length;
  assert.ok(count >= 55 && count <= 125, `Route count ${count} is far from the last audited total (116) — re-verify the registry reflects reality, not just that it matches.`);
});

test("extractLiveRoutes discovers routes mounted on subrouters and path prefixes (SEC-AUTH-05)", () => {
  const app = express();
  const subRouter = express.Router();
  subRouter.get("/items", (_req, res) => res.json([]));
  subRouter.post("/items", (_req, res) => res.json({}));
  app.use("/sub", subRouter);
  app.use("/media", (_req, res) => res.send("media"));
  const routes = extractLiveRoutes(app);
  const keys = routes.map((r) => `${r.method} ${r.path}`);
  assert.ok(keys.includes("GET /sub/items"), "must discover GET on mounted subrouter");
  assert.ok(keys.includes("POST /sub/items"), "must discover POST on mounted subrouter");
  assert.ok(keys.includes("GET /media"), "must discover GET /media mounted prefix");
});

