import express from "express";
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { CampaignManager } from "../campaign/campaign-manager.js";
import { BillingLedger } from "../billing/ledger.js";
import { CampaignGraphManager } from "../facts/graph-manager.js";
import { config } from "../config.js";
import type { IdentityProvider } from "../identity/identity.js";
import { testPool, bumpAccountsSequence } from "../testing/test-db.js";
import { createServer, type ServerDeps } from "./server.js";
import { extractLiveRoutes } from "./security-route-registry.js";
import { RollcallManager } from "../rollcall/rollcall-manager.js";
import { DiskObjectStore } from "../storage/disk-object-store.js";
import { ConsoleMagicLinkMailer } from "../identity/mailer.js";

async function fixture() {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "scenekiln-isolation-"));
  const campaign = new CampaignManager(pool, dir);
  const accountId = 900001 + Math.floor(Math.random() * 1000000);
  const ids = [accountId, accountId + 1];
  await pool.query("INSERT INTO accounts (id, email) OVERRIDING SYSTEM VALUE VALUES ($1,$2),($3,$4) ON CONFLICT (id) DO NOTHING", [ids[0], `adam-${ids[0]}@example.test`, ids[1], `david-${ids[1]}@example.test`]);
  await bumpAccountsSequence(pool);
  const adam = await campaign.createCampaign("Adam private campaign", undefined, String(ids[0]));
  const david = await campaign.createCampaign("David private campaign", undefined, String(ids[1]));
  await campaign.setCurrentCampaignId(david.id, ids[1]);
  const graph = new CampaignGraphManager(pool);
  await graph.createNode(adam.id, { name: "Adam secret", type: "character", description: "Private" });
  await graph.createNode(david.id, { name: "David secret", type: "character", description: "Private" });
  await mkdir(path.join(dir, david.id), { recursive: true });
  await writeFile(path.join(dir, david.id, "photo.png"), "david private campaign photo");
  for (const [id, slug, accountId] of [[adam.id, "adam-session", ids[0]], [david.id, "david-session", ids[1]]] as const) {
    const session = await pool.query<{ id: string }>("INSERT INTO game_sessions (campaign_id, slug, name, lifecycle, chunk_duration_seconds, recap) VALUES ($1,$2,$3,'ENDED',300,$4) RETURNING id", [id, slug, `${slug} private`, { status: "ready", secret: slug }]);
    await pool.query("INSERT INTO chunks (session_id, index, status, transcript_key) VALUES ($1,0,'DONE',$2)", [session.rows[0].id, `${id}/sessions/${slug}/transcripts/chunk-000.txt`]);
    await pool.query("INSERT INTO rollcall_samples (campaign_id, session_id, character_id, storage_key, mime, duration_seconds) VALUES ($1,$2,'hero',$3,'audio/webm',1)", [id, session.rows[0].id, `${id}/sessions/${slug}/rollcall/hero.webm`]);
    await pool.query("INSERT INTO images (campaign_id, session_id, kind, storage_key, mime, source) VALUES ($1,$2,'scene',$3,'image/png','uploaded')", [id, session.rows[0].id, `${id}/sessions/${slug}/images/scene.png`]);
    await pool.query("INSERT INTO account_balance (account_id, balance_micros_usd) VALUES ($1,1000000)", [accountId]);
    await campaign.addCharacter(id, `${slug} hero`, "Private character");
    for (const [folder, name, content] of [["transcripts", "chunk-000.txt", `${slug} private transcript`], ["audio", "chunk-001.webm", `${slug} private audio`], ["recap", "segment.mp3", `${slug} private recap`], ["rollcall", "hero.webm", `${slug} private rollcall`], ["images", "scene.png", `${slug} private image`]] as const) {
      const target = path.join(dir, id, "sessions", slug, folder);
      await mkdir(target, { recursive: true });
      await writeFile(path.join(target, name), content);
    }
  }
  const snapshot = async () => {
    const result = await pool.query("SELECT (SELECT row_to_json(c) FROM campaigns c WHERE id=$1) AS campaign, (SELECT json_agg(row_to_json(s)) FROM game_sessions s WHERE campaign_id=$1) AS sessions, (SELECT json_agg(row_to_json(ch)) FROM chunks ch JOIN game_sessions s ON s.id=ch.session_id WHERE s.campaign_id=$1) AS chunks, (SELECT json_agg(row_to_json(i)) FROM images i WHERE campaign_id=$1) AS images, (SELECT json_agg(row_to_json(r)) FROM rollcall_samples r WHERE campaign_id=$1) AS rollcall, (SELECT json_agg(row_to_json(n)) FROM fact_nodes n WHERE campaign_id=$1) AS facts, (SELECT json_agg(row_to_json(ch)) FROM characters ch WHERE campaign_id=$1) AS characters, (SELECT row_to_json(b) FROM account_balance b WHERE account_id=$2) AS balance", [david.id, ids[1]]);
    return result.rows[0];
  };
  const rollcall = new RollcallManager(pool, new DiskObjectStore(dir));
  const deps = { pool, campaign, campaignsDir: dir, publicDir: path.resolve("public"), billing: new BillingLedger(pool), rollcall, sessions: { findActive: () => ({ campaignId: david.id, sessionId: "david-session" }) }, getSettings: () => ({ openrouterModel: "private-setting" }), updateSettings: async () => { throw new Error("unauthorized settings write"); }, selectCampaign: async (id: string, accountId?: number) => campaign.setCurrentCampaignId(id, accountId) } as unknown as ServerDeps;
  const serve = async (ownerId?: number) => {
    const identity: IdentityProvider = { async currentOwner() { return ownerId === undefined ? undefined : { ownerId: String(ownerId) }; } };
    const app = createServer({ ...deps, identity });
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return { app, base: `http://127.0.0.1:${address.port}`, close: () => new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve())) };
  };
  return { pool, dir, adam, david, ids, snapshot, serve, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

async function assertIsolated(base: string, method: string, url: string, davidId: string) {
  const response = await fetch(base + url, { method, ...(method === "GET" ? {} : { headers: { "Content-Type": "application/json" }, body: "{}" }) });
  const body = await response.text();
  assert.ok(response.status === 403 || response.status === 404, `${method} ${url}: ${response.status} ${body.slice(0, 200)}`);
  assert.ok(!body.includes(davidId) && !body.includes("david-session") && !body.includes("private"), `${method} ${url} leaked data`);
}

test("every campaign-scoped route denies Adam access to David's data without leaking or changing it", async () => {
  const f = await fixture();
  const server = await f.serve(f.ids[0]);
  try {
    const routes = extractLiveRoutes(server.app).filter(r => r.path.startsWith("/api/campaigns/:campaignId"));
    assert.ok(routes.length > 50, `only ${routes.length} scoped routes discovered`);
    const cases = routes.map(({ method, path: route }) => ({ method, path: route.replace(":campaignId", f.david.id).replace(":sessionId", "david-session").replace(":characterId", "hero").replace(":imageId", "00000000-0000-0000-0000-000000000001").replace(":nodeId", "1").replace(":edgeId", "1").replace(":cardId", "1").replace(":chunkId", "chunk-001").replace(/:id\b/g, route.includes("/sessions/") ? "david-session" : "chunk-001") }));
    cases.push({ method: "GET", path: `/api/state?campaignId=${f.david.id}` }, { method: "GET", path: `/events?campaignId=${f.david.id}` });
    const before = await f.snapshot();
    for (const row of cases) {
      await assertIsolated(server.base, row.method, row.path, f.david.id);
      assert.deepEqual(await f.snapshot(), before, `${row.method} ${row.path} changed David's data`);
    }
  } finally { await server.close(); await f.cleanup(); }
});

test("an unguarded new campaign route is discovered and fails the isolation assertion", async () => {
  const app = express();
  app.get("/api/campaigns/:campaignId/unprotected", (req, res) => res.json({ secret: req.params.campaignId }));
  const route = extractLiveRoutes(app).find(r => r.path === "/api/campaigns/:campaignId/unprotected");
  assert.ok(route);
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    await assert.rejects(assertIsolated(`http://127.0.0.1:${address.port}`, route.method, route.path.replace(":campaignId", "david-secret"), "david-secret"), /200/);
  } finally { await new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve())); }
});

test("anonymous and foreign accounts cannot enumerate, mutate settings, or fetch private media", async () => {
  const f = await fixture();
  const anonymous = await f.serve();
  const adam = await f.serve(f.ids[0]);
  const david = await f.serve(f.ids[1]);
  const originalMode = config.deploymentMode;
  config.deploymentMode = "hosted";
  try {
    const before = await f.snapshot();
    for (const [visitor, label] of [[anonymous, "anonymous"], [adam, "Adam"]] as const) {
      const response = await fetch(visitor.base + "/tv", { redirect: "manual" });
      assert.equal(response.status, 404, `${label} saw the global TV session: ${await response.text()}`);
      assert.ok(!String(response.headers.get("location")).includes(f.david.id));
    }
    const davidTv = await fetch(david.base + "/tv", { redirect: "manual" });
    assert.equal(davidTv.status, 302);
    assert.ok(davidTv.headers.get("location")?.includes(f.david.id));
    for (const [method, url, body] of [["GET", "/api/campaigns"], ["GET", "/api/campaigns/current"], ["POST", "/api/campaigns", JSON.stringify({ name: "anonymous campaign" })], ["POST", "/api/campaigns/import", "invalid archive"], ["GET", "/api/billing/ledger"], ["POST", `/api/admin/accounts/${f.ids[1]}/promo-grants`, "{}"], ["GET", "/api/settings"], ["PATCH", "/api/settings", JSON.stringify({ openrouterModel: "ATTACKER" })]] as const) {
      const response = await fetch(anonymous.base + url, { method, ...(body ? { body, headers: { "Content-Type": url.endsWith("/import") ? "application/octet-stream" : "application/json" } } : {}) });
      const text = await response.text();
      assert.equal(response.status, 401, `${method} ${url}: ${response.status} ${text.slice(0, 200)}`);
      assert.ok(!text.includes(f.david.id) && !text.includes("private"), `${url} leaked data`);
      assert.deepEqual(await f.snapshot(), before, `${url} changed David's data`);
    }
    for (const file of ["photo.png", "sessions/david-session/transcripts/chunk-000.txt", "sessions/david-session/audio/chunk-001.webm", "sessions/david-session/recap/segment.mp3", "sessions/david-session/rollcall/hero.webm", "sessions/david-session/images/scene.png"]) {
      const url = `/media/${f.david.id}/${file}`;
      for (const intruder of [anonymous, adam]) {
        const response = await fetch(intruder.base + url);
        assert.equal(response.status, 404, `${url} leaked to ${intruder === adam ? "Adam" : "anonymous"}`);
        assert.ok(!(await response.text()).includes("private"));
        assert.deepEqual(await f.snapshot(), before);
      }
      assert.equal((await fetch(david.base + url)).status, 200, `David cannot read ${url}`);
    }
    for (const method of ["GET", "PATCH"] as const) {
      const response = await fetch(adam.base + "/api/settings", { method, ...(method === "PATCH" ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ openrouterModel: "ATTACKER" }) } : {}) });
      assert.equal(response.status, 403);
      assert.ok(!(await response.text()).includes("private-setting"));
      assert.deepEqual(await f.snapshot(), before);
    }
    const ownList = await (await fetch(adam.base + "/api/campaigns")).text();
    assert.ok(!ownList.includes(f.david.id) && !ownList.includes("David private"));
    const current = await (await fetch(adam.base + "/api/campaigns/current")).json() as { campaignId?: string };
    assert.equal(current.campaignId, undefined);
    const davidCurrent = await (await fetch(david.base + "/api/campaigns/current")).json() as { campaignId?: string };
    assert.equal(davidCurrent.campaignId, f.david.id);
    assert.deepEqual(await f.snapshot(), before);
  } finally { config.deploymentMode = originalMode; await Promise.all([anonymous.close(), adam.close(), david.close()]); await f.cleanup(); }
});

test("cross-tenant rollcall reuse IDOR is rejected (SEC-AUTH-01)", async () => {
  const f = await fixture();
  const adam = await f.serve(f.ids[0]);
  try {
    const davidSessionRes = await f.pool.query<{ id: number }>(
      "SELECT id FROM game_sessions WHERE campaign_id = $1 AND slug = 'david-session'",
      [f.david.id],
    );
    const davidSessionId = Number(davidSessionRes.rows[0].id);
    const response = await fetch(`${adam.base}/api/campaigns/${f.adam.id}/sessions/adam-session/rollcall/reuse`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fromSessionId: davidSessionId }),
    });
    assert.equal(response.status, 404, `Expected 404, got ${response.status}: ${await response.text()}`);
    const adamReusedSamples = await f.pool.query(
      "SELECT * FROM rollcall_samples WHERE campaign_id = $1 AND source = 'reused'",
      [f.adam.id],
    );
    assert.equal(adamReusedSamples.rows.length, 0, "Foreign rollcall samples were copied across tenants");
  } finally {
    await adam.close();
    await f.cleanup();
  }
});

test("active campaign selection is partitioned by account id and does not clobber across tenants (SEC-AUTH-07)", async () => {
  const originalMode = config.deploymentMode;
  config.deploymentMode = "hosted";
  const f = await fixture();
  const adam = await f.serve(f.ids[0]);
  const david = await f.serve(f.ids[1]);
  try {
    // Adam selects Adam's campaign
    const adamSelect = await fetch(`${adam.base}/api/campaigns/${f.adam.id}/select`, {
      method: "POST",
    });
    assert.equal(adamSelect.status, 200);

    // David selects David's campaign
    const davidSelect = await fetch(`${david.base}/api/campaigns/${f.david.id}/select`, {
      method: "POST",
    });
    assert.equal(davidSelect.status, 200);

    // Both query /current: Adam must get Adam's campaign, David must get David's campaign
    const adamCurrent = await (await fetch(`${adam.base}/api/campaigns/current`)).json() as { campaignId?: string };
    const davidCurrent = await (await fetch(`${david.base}/api/campaigns/current`)).json() as { campaignId?: string };

    assert.equal(adamCurrent.campaignId, f.adam.id, "Adam's current selection was clobbered by David's selection");
    assert.equal(davidCurrent.campaignId, f.david.id, "David's current selection does not match David's campaign");
  } finally {
    config.deploymentMode = originalMode;
    await Promise.all([adam.close(), david.close()]);
    await f.cleanup();
  }
});

test("security headers include enforcing Content-Security-Policy instead of Report-Only (SEC-AUTH-08)", async () => {
  const f = await fixture();
  const adam = await f.serve(f.ids[0]);
  try {
    const res = await fetch(`${adam.base}/api/campaigns`);
    assert.ok(res.headers.get("content-security-policy"), "Expected enforcing Content-Security-Policy header");
    assert.equal(res.headers.get("content-security-policy-report-only"), null, "Content-Security-Policy should not be in report-only mode");
  } finally {
    await adam.close();
    await f.cleanup();
  }
});

test("ConsoleMagicLinkMailer redacts sensitive auth token from logged output (SEC-AUTH-09)", async () => {
  const mailer = new ConsoleMagicLinkMailer();
  const originalLog = console.log;
  const logged: string[] = [];
  console.log = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    await mailer.sendLoginLink("user@example.test", "https://example.com/api/auth/magic-link/consume?token=supersecrettoken1234567890");
    assert.equal(logged.length, 1);
    assert.ok(logged[0].includes("user@example.test"));
    assert.ok(!logged[0].includes("supersecrettoken1234567890"), "Raw auth token leaked in log statement");
    assert.ok(logged[0].includes("[REDACTED]"), "Expected [REDACTED] in token log statement");
  } finally {
    console.log = originalLog;
  }
});




