import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

process.env.DATABASE_URL = process.env.DATABASE_URL ?? "postgres://localhost/dummy";
process.env.ADMIN_TOOLS_ENABLED = "true";

const { createServer } = await import("./server.js");
const { extractLiveRouteTable, formatRouteTableSnapshot } = await import("./security-route-registry.js");
const { config } = await import("../config.js");
type ServerDeps = import("./server.js").ServerDeps;

function createProbeServer(mode: "self-host" | "hosted") {
  const originalMode = config.deploymentMode;
  try {
    config.deploymentMode = mode;
    return createServer({
      campaignsDir: "/tmp/route-snapshot",
      publicDir: path.resolve("public"),
      sessions: {
        activeCampaignIds: () => [],
        get: () => ({ snapshot: () => ({}), on: () => {}, off: () => {} }),
        peek: () => undefined,
        findActive: () => undefined,
      },
      campaign: { on: () => {}, off: () => {} },
      pool: { query: async () => ({ rows: [] }) },
      billing: {} as any,
      getSettings: () => ({}),
      auth: { pool: {} as any, mailer: {} as any },
      oauth: { pool: {} as any, publicBaseUrl: "http://localhost:9004" },
      recap: {} as any,
      rollcall: {} as any,
    } as unknown as ServerDeps);
  } finally {
    config.deploymentMode = originalMode;
  }
}

test("route table snapshot matches byte-for-byte in both self-host and hosted modes", () => {
  const selfHostRoutes = extractLiveRouteTable(createProbeServer("self-host"));
  const hostedRoutes = extractLiveRouteTable(createProbeServer("hosted"));

  const actualSnapshot = [
    "# SELF-HOST ROUTES",
    formatRouteTableSnapshot(selfHostRoutes),
    "",
    "# HOSTED ROUTES",
    formatRouteTableSnapshot(hostedRoutes),
    "",
  ].join("\n");

  const expectedSnapshotPath = path.resolve("src/server/route-table.snapshot.txt");
  const expectedSnapshot = fs.readFileSync(expectedSnapshotPath, "utf8");

  assert.equal(
    actualSnapshot,
    expectedSnapshot,
    "The mounted Express route table and middleware chains must match src/server/route-table.snapshot.txt byte-for-byte. " +
      "If route order or middleware (requireRole, rateLimiter, spendGuard, mutation, parsers) changed, verify that the change was intentional.",
  );
});

test("global middleware registration order is preserved", () => {
  const app = createServer({
    campaignsDir: "/tmp/mw-order-probe",
    publicDir: path.resolve("public"),
    podId: "probe-pod-1",
    sessions: { activeCampaignIds: () => [], get: () => ({ snapshot: () => ({}), on: () => {}, off: () => {} }), peek: () => undefined, findActive: () => undefined },
    campaign: { on: () => {}, off: () => {} },
    pool: { query: async () => ({ rows: [] }) },
    billing: {} as any,
    getSettings: () => ({}),
  } as unknown as ServerDeps);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const stack = (app as any)._router.stack as Array<any>;
  const globalNames: string[] = [];

  for (const layer of stack) {
    if (!layer.route) {
      const fnStr = layer.handle?.toString() || "";
      if (fnStr.includes("X-Pod-Id")) globalNames.push("podIdHeader");
      else if (layer.name === "jsonParser") globalNames.push("jsonParser");
      else if (fnStr.includes("currentOwner")) globalNames.push("attachOwner");
      else if (fnStr.includes("parseCookie") || fnStr.includes("attachImpersonation")) globalNames.push("attachImpersonation");
      else if (fnStr.includes("req.impersonation")) globalNames.push("impersonationGate");
      else if (fnStr.includes("X-Content-Type-Options")) globalNames.push("securityHeaders");
      else if (layer.name.startsWith("rateLimiter")) globalNames.push(layer.name);
      else if (fnStr.includes("readCampaignId")) globalNames.push("campaignMembershipGate");
      else if (layer.handle?.length === 4) globalNames.push("errorHandler");
    }
  }

  // Verify critical ordering invariants
  const jsonIdx = globalNames.indexOf("jsonParser");
  const ownerIdx = globalNames.indexOf("attachOwner");
  const secIdx = globalNames.indexOf("securityHeaders");
  const rateIdx = globalNames.indexOf("rateLimiter:global-ip");
  const gateIdx = globalNames.indexOf("campaignMembershipGate");
  const errIdx = globalNames.indexOf("errorHandler");

  assert.ok(jsonIdx !== -1 && jsonIdx < ownerIdx, "jsonParser must run before attachOwner");
  assert.ok(ownerIdx < secIdx, "attachOwner must run before security headers");
  assert.ok(secIdx < rateIdx, "security headers must be set before rate limiter");
  assert.ok(rateIdx < gateIdx, "global IP rate limiter must run before campaign membership gate");
  assert.ok(errIdx === globalNames.length - 1, "global errorHandler must be the last middleware in the stack");
});
