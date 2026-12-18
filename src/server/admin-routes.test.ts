/**
 * Integration coverage for the admin console (the admin console work): platform-admin
 * gating, impersonation start/end and how it interacts with membership,
 * campaign deletion, and balance adjustments. Companion to
 * platform-admin.test.ts (role reconciliation) and membership-gate.test.ts
 * (per-campaign roles) — this covers the cross-account admin surface.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";

// Must be set before ./server.js (and its config.js import) loads: config
// reads ADMIN_TOOLS_ENABLED once at module-init time, so server.js/config.js
// are dynamically imported below rather than statically (which ESM would
// hoist above this assignment). Card default is off, so these tests opt in
// explicitly, same as production would.
process.env.ADMIN_TOOLS_ENABLED = "true";
const { CampaignManager } = await import("../campaign/campaign-manager.js");
const { BillingLedger } = await import("../billing/ledger.js");
const { createServer } = await import("./server.js");
const { testPool, bumpAccountsSequence } = await import("../testing/test-db.js");
type ServerDeps = import("./server.js").ServerDeps;
type IdentityProvider = import("../identity/identity.js").IdentityProvider;

function identityAs(ownerId: string | undefined): IdentityProvider {
  return { async currentOwner() { return ownerId === undefined ? undefined : { ownerId }; } };
}

async function startServer(deps: Partial<ServerDeps>) {
  const app = createServer(deps as ServerDeps);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { server, base: `http://127.0.0.1:${address.port}` };
}

function cookieFrom(res: Response, _name: string): string | undefined {
  const setCookie = res.headers.get("set-cookie");
  return setCookie?.split(";")[0].split("=").slice(1).join("=");
}

async function createAccount(pool: Awaited<ReturnType<typeof testPool>>, role: "user" | "platform_admin" = "user"): Promise<number> {
  const id = 200001 + Math.floor(Math.random() * 100000);
  await pool.query("INSERT INTO accounts (id, email, role) OVERRIDING SYSTEM VALUE VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING", [id, `acct-${id}@example.test`, role]);
  await bumpAccountsSequence(pool);
  return id;
}

test("admin console: non-admin gets 403 on every /api/admin route; platform admin can list accounts and read the audit log", async () => {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-admin-"));
  try {
    const campaign = new CampaignManager(pool, dir);
    const billing = new BillingLedger(pool);
    const adminId = await createAccount(pool, "platform_admin");
    const userId = await createAccount(pool, "user");
    const deps: Partial<ServerDeps> = { campaign, campaignsDir: dir, publicDir: path.resolve("public"), pool, billing, startSession: async () => {}, continueSession: async () => {}, deleteSession: async () => {} };

    {
      const { server, base } = await startServer({ ...deps, identity: identityAs(String(userId)) });
      try {
        assert.equal((await fetch(`${base}/api/admin/accounts`)).status, 403);
        assert.equal((await fetch(`${base}/api/admin/audit-log`)).status, 403);
        assert.equal((await fetch(`${base}/api/admin/campaigns/00000000-0000-0000-0000-000000000000`, { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reason: "x" }) })).status, 403);
      } finally {
        await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
      }
    }

    {
      const { server, base } = await startServer({ ...deps, identity: identityAs(String(adminId)) });
      try {
        const accountsRes = await fetch(`${base}/api/admin/accounts`);
        assert.equal(accountsRes.status, 200);
        const { accounts } = await accountsRes.json() as { accounts: { id: number }[] };
        assert.ok(accounts.some((a) => a.id === userId));

        const auditRes = await fetch(`${base}/api/admin/audit-log`);
        assert.equal(auditRes.status, 200);
      } finally {
        await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("admin console: impersonation makes every downstream check evaluate as the target, is audited on start and end, and cannot be layered with admin-tool access", async () => {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-admin-"));
  try {
    const campaign = new CampaignManager(pool, dir);
    const billing = new BillingLedger(pool);
    const adminId = await createAccount(pool, "platform_admin");
    const targetId = await createAccount(pool, "user");
    const created = await campaign.createCampaign("Impersonation test", undefined, String(targetId));
    const deps: Partial<ServerDeps> = { campaign, campaignsDir: dir, publicDir: path.resolve("public"), pool, billing, startSession: async () => {}, continueSession: async () => {}, deleteSession: async () => {} };

    const { server, base } = await startServer({ ...deps, identity: identityAs(String(adminId)) });
    try {
      // Before impersonating, the admin (not a member) is denied the target's campaign.
      assert.equal((await fetch(`${base}/api/campaigns/${created.id}`)).status, 404);

      const startRes = await fetch(`${base}/api/admin/impersonate`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ targetAccountId: targetId, reason: "support ticket #1" }) });
      assert.equal(startRes.status, 200);
      const impersonationCookie = cookieFrom(startRes, "dnd_impersonation");
      assert.ok(impersonationCookie);

      const asTarget = await fetch(`${base}/api/campaigns/${created.id}`, { headers: { cookie: `dnd_impersonation=${impersonationCookie}` } });
      assert.equal(asTarget.status, 200, "impersonation must make the request evaluate as the target account");

      // Admin tools are unreachable while impersonating.
      const blockedAdmin = await fetch(`${base}/api/admin/accounts`, { headers: { cookie: `dnd_impersonation=${impersonationCookie}` } });
      assert.equal(blockedAdmin.status, 403);

      const endRes = await fetch(`${base}/api/admin/impersonate/end`, { method: "POST", headers: { cookie: `dnd_impersonation=${impersonationCookie}` } });
      assert.equal(endRes.status, 200);

      // Ended token no longer resolves — falls back to the admin's own (non-member) identity.
      const afterEnd = await fetch(`${base}/api/campaigns/${created.id}`, { headers: { cookie: `dnd_impersonation=${impersonationCookie}` } });
      assert.equal(afterEnd.status, 404);

      const auditRes = await fetch(`${base}/api/admin/audit-log`);
      const { entries } = await auditRes.json() as { entries: { action: string; actorAccountId: number; targetAccountId: number }[] };
      const start = entries.find((e) => e.action === "admin.impersonate_start");
      const end = entries.find((e) => e.action === "admin.impersonate_end");
      assert.ok(start && start.actorAccountId === adminId && start.targetAccountId === targetId);
      assert.ok(end && end.actorAccountId === adminId && end.targetAccountId === targetId);
    } finally {
      await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("admin console: campaign deletion requires a reason, removes the campaign, and is audited; balance adjustment moves the ledger and is idempotent", async () => {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-admin-"));
  try {
    const campaign = new CampaignManager(pool, dir);
    const billing = new BillingLedger(pool);
    const adminId = await createAccount(pool, "platform_admin");
    const ownerId = await createAccount(pool, "user");
    const created = await campaign.createCampaign("To be deleted", undefined, String(ownerId));
    const deps: Partial<ServerDeps> = { campaign, campaignsDir: dir, publicDir: path.resolve("public"), pool, billing, startSession: async () => {}, continueSession: async () => {}, deleteSession: async () => {} };

    const { server, base } = await startServer({ ...deps, identity: identityAs(String(adminId)) });
    try {
      const noReason = await fetch(`${base}/api/admin/campaigns/${created.id}`, { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}) });
      assert.equal(noReason.status, 400);

      const del = await fetch(`${base}/api/admin/campaigns/${created.id}`, { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reason: "GDPR request" }) });
      assert.equal(del.status, 200);
      assert.equal((await pool.query("SELECT 1 FROM campaigns WHERE id = $1", [created.id])).rowCount, 0);

      const unknown = await fetch(`${base}/api/admin/campaigns/${created.id}`, { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reason: "again" }) });
      assert.equal(unknown.status, 404);

      const key = crypto.randomUUID();
      const adjust = await fetch(`${base}/api/admin/accounts/${ownerId}/balance-adjustments`, { method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": key }, body: JSON.stringify({ deltaMicrosUsd: 5_000_000, reason: "goodwill credit" }) });
      assert.equal(adjust.status, 201);
      const balance = await billing.entries(ownerId);
      assert.equal(balance.reduce((sum, e) => sum + e.deltaMicrosUsd, 0), 5_000_000);

      const retry = await fetch(`${base}/api/admin/accounts/${ownerId}/balance-adjustments`, { method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": key }, body: JSON.stringify({ deltaMicrosUsd: 5_000_000, reason: "goodwill credit" }) });
      assert.equal(retry.status, 201);
      assert.equal((await billing.entries(ownerId)).length, balance.length, "retried idempotency key must not create a second entry");
    } finally {
      await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("admin console: with ADMIN_TOOLS_ENABLED unset (card default), admin routes are unregistered and return 404, never 403 — a disabled console must look like it doesn't exist", async () => {
  const { execFileSync } = await import("node:child_process");
  const script = `
    const assert = require("node:assert/strict");
    (async () => {
      const path = require("node:path");
      const { once } = require("node:events");
      const { createServer } = await import("./src/server/server.js");
      const app = createServer({ campaignsDir: "/tmp/admin-disabled-probe", publicDir: path.resolve("public") });
      const server = app.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      const base = \`http://127.0.0.1:\${address.port}\`;
      assert.equal((await fetch(\`\${base}/api/admin/accounts\`)).status, 404);
      assert.equal((await fetch(\`\${base}/api/admin/impersonate\`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 404);
      server.close();
    })();
  `;
  const env = { ...process.env };
  delete env.ADMIN_TOOLS_ENABLED;
  execFileSync(process.execPath, ["--import", "tsx", "-e", script], { cwd: path.resolve("."), env, stdio: "pipe" });
});

test("admin console: impersonation is read-only — every mutating verb is rejected with 403 while a read still succeeds", async () => {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-admin-"));
  try {
    const campaign = new CampaignManager(pool, dir);
    const billing = new BillingLedger(pool);
    const adminId = await createAccount(pool, "platform_admin");
    const targetId = await createAccount(pool, "user");
    const created = await campaign.createCampaign("Read-only impersonation test", undefined, String(targetId));
    const deps: Partial<ServerDeps> = { campaign, campaignsDir: dir, publicDir: path.resolve("public"), pool, billing, startSession: async () => {}, continueSession: async () => {}, deleteSession: async () => {} };

    const { server, base } = await startServer({ ...deps, identity: identityAs(String(adminId)) });
    try {
      const startRes = await fetch(`${base}/api/admin/impersonate`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ targetAccountId: targetId, reason: "read-only check" }) });
      const impersonationCookie = cookieFrom(startRes, "dnd_impersonation");
      const cookie = `dnd_impersonation=${impersonationCookie}`;

      const write = await fetch(`${base}/api/campaigns/${created.id}`, { method: "PUT", headers: { "Content-Type": "application/json", cookie }, body: "{}" });
      assert.equal(write.status, 403);

      const read = await fetch(`${base}/api/campaigns/${created.id}`, { headers: { cookie } });
      assert.equal(read.status, 200, "reads must still work while impersonating");

      // The one exception: ending the impersonation session itself is a POST that must still work.
      const end = await fetch(`${base}/api/admin/impersonate/end`, { method: "POST", headers: { cookie } });
      assert.equal(end.status, 200);
    } finally {
      await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/**
 * item 3: a failed image call (succeeded=false, but with a real
 * provider-billed costUsd — the provider can charge even on a failure) plus
 * its retry's succeeded=true row must not both count toward this report's
 * total, matching spend-guard.ts/typical-game.ts's own succeeded=true
 * convention. Before this fix the endpoint summed every row regardless of
 * `succeeded`, double-counting a failed+retried image.
 */
test("admin console: GET /api/admin/generation-costs only sums succeeded rows, matching spend-guard's convention", async () => {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-admin-costs-"));
  try {
    const campaign = new CampaignManager(pool, dir);
    const billing = new BillingLedger(pool);
    const adminId = await createAccount(pool, "platform_admin");
    const created = await campaign.createCampaign("Cost Report Test");
    await pool.query(
      `INSERT INTO generation_costs (campaign_id, call_type, model, provider_cost_usd, provider_cost_micros, succeeded) VALUES
         ($1, 'image', 'test-model', 0.02, 20000, false),
         ($1, 'image', 'test-model', 0.04, 40000, true)`,
      [created.id],
    );
    const deps: Partial<ServerDeps> = { campaign, campaignsDir: dir, publicDir: path.resolve("public"), pool, billing, startSession: async () => {}, continueSession: async () => {}, deleteSession: async () => {} };

    const { server, base } = await startServer({ ...deps, identity: identityAs(String(adminId)) });
    try {
      const res = await fetch(`${base}/api/admin/generation-costs?days=365`);
      assert.equal(res.status, 200);
      const { rows } = await res.json() as { rows: { callType: string; providerCostUsd: string | null; count: number }[] };
      const imageRow = rows.find((r) => r.callType === "image");
      assert.ok(imageRow, "the successful image row must still be reported");
      assert.equal(imageRow!.providerCostUsd, "0.04", "the failed row's 0.02 must not be added to the successful retry's 0.04");
      assert.equal(imageRow!.count, 1, "only the succeeded row counts");
    } finally {
      await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    }
  } finally {
    await pool.query("DELETE FROM generation_costs WHERE campaign_id = (SELECT id FROM campaigns WHERE name = 'Cost Report Test')").catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});
