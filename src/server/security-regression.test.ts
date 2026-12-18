/**
 * Regression tests for the negative classes the three 2026-09-22 security
 * audits (the 2026-09-22 security audits (not in this repository)) checked by hand: SQL injection
 * via params, path traversal via storage keys, an XSS payload surviving the
 * model->store->render chain, unauthorized cross-campaign access, and the
 * upload size limit. These must fail on vulnerable code and pass on fixed
 * code — see security-route-registry.test.ts for the companion
 * "every route has a documented posture" coverage test.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { CampaignManager } from "../campaign/campaign-manager.js";
import { CampaignGraphManager } from "../facts/graph-manager.js";
import { SessionRegistry, validateSessionIds } from "../session/session-manager.js";
import { DiskObjectStore } from "../storage/disk-object-store.js";
import { createServer, type ServerDeps } from "./server.js";
import { testPool } from "../testing/test-db.js";
import { config } from "../config.js";

// --- SQL injection ----------------------------------------------------------

test("SQL injection: a campaignId containing an injection payload cannot alter the campaigns table", async () => {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-sqli-"));
  try {
    const campaign = new CampaignManager(pool, dir);
    const before = await pool.query("SELECT count(*) FROM campaigns");

    const payload = "x'; DROP TABLE campaigns; --";
    // Postgres rejects the malformed UUID (invalid input syntax) before the
    // query can even run — this IS the parameterized-query defense working,
    // not campaign-manager code catching it; either rejection reason proves
    // the payload never reached raw SQL string interpolation.
    await assert.rejects(() => campaign.getCampaign(payload), /Unknown campaign|invalid input syntax for type uuid/);

    const after = await pool.query("SELECT count(*) FROM campaigns");
    assert.equal(after.rows[0].count, before.rows[0].count, "table must survive an injection attempt through a parameterized query");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("SQL injection: an injection payload in a fact-graph node name is stored and returned as inert data, never executed", async () => {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-sqli-graph-"));
  try {
    const campaign = new CampaignManager(pool, dir);
    const graph = new CampaignGraphManager(pool);
    const created = await campaign.createCampaign("SQLi graph test");
    const before = await pool.query("SELECT count(*) FROM fact_nodes");

    const payload = "'; DROP TABLE fact_nodes; --";
    const node = await graph.createNode(created.id, { name: payload, type: "character", description: payload });
    assert.equal(node.name, payload, "the payload must round-trip unchanged, proving it was bound as a parameter, not concatenated");

    const after = await pool.query("SELECT count(*) FROM fact_nodes");
    assert.equal(Number(after.rows[0].count), Number(before.rows[0].count) + 1, "exactly one row inserted — no injected statement ran");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// --- Path traversal ----------------------------------------------------------

test("path traversal: campaignId/sessionId with '../' segments is rejected before any filesystem path is built", () => {
  for (const bad of ["../escape", "..", "a/../b", "..%2fescape", "/etc/passwd"]) {
    assert.throws(() => validateSessionIds(bad, "safe-session"), /Invalid campaign or session ID/, `campaignId "${bad}" must be rejected`);
    assert.throws(() => validateSessionIds("safe-campaign", bad), /Invalid campaign or session ID/, `sessionId "${bad}" must be rejected`);
  }
});

test("path traversal: DiskObjectStore refuses any key that resolves outside its root", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "dnd-traversal-store-"));
  try {
    const store = new DiskObjectStore(root);
    for (const bad of ["../escape.txt", "../../etc/passwd", "a/../../b"]) {
      await assert.rejects(() => store.putObject(bad, Buffer.from("x"), "text/plain"), /escapes storage root/, `key "${bad}" must be rejected`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("path traversal: DELETE /api/campaigns/:campaignId/sessions/:id with a traversal id is a clean 400, not a filesystem operation", async () => {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-traversal-http-"));
  try {
    const app = createServer({ campaignsDir: dir, publicDir: path.resolve("public"), pool } as ServerDeps);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;
    try {
      const res = await fetch(`${base}/api/campaigns/whatever/sessions/${encodeURIComponent("../../etc/passwd")}`, { method: "DELETE" });
      assert.equal(res.status, 400);
      const body = await res.json() as { ok: boolean; error: string };
      assert.equal(body.ok, false);
      assert.match(body.error, /Invalid campaign or session ID/);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// --- XSS surviving the model -> store -> render chain ------------------------

test("XSS: a script-tag payload written through the model-facing fact-graph API round-trips as inert text, never HTML", async () => {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-xss-graph-"));
  try {
    const campaign = new CampaignManager(pool, dir);
    const graph = new CampaignGraphManager(pool);
    const created = await campaign.createCampaign("XSS graph test");
    const payload = "<img src=x onerror=alert(1)>";

    const node = await graph.createNode(created.id, { name: "Tobin", type: "character", description: payload });
    const loaded = await graph.load(created.id);
    assert.equal(loaded.nodes.find((n) => n.id === node.id)?.description, payload, "storage must preserve the payload as literal text (no sanitize-by-mangling, no execution)");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("XSS: the current React app (public-src) contains no dangerouslySetInnerHTML — the only client-side escape hatch that could turn stored LLM/fact text into executable markup", async () => {
  const { readdir, readFile } = await import("node:fs/promises");

  async function collectFiles(dir: string): Promise<string[]> {
    const out: string[] = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...await collectFiles(full));
      else if (entry.name.endsWith(".tsx") || entry.name.endsWith(".ts")) out.push(full);
    }
    return out;
  }

  const files = await collectFiles(path.resolve("public-src/src"));
  assert.ok(files.length > 20, "sanity check: the React app source tree should have well over 20 files");
  const offenders: string[] = [];
  for (const file of files) {
    const content = await readFile(file, "utf8");
    if (content.includes("dangerouslySetInnerHTML")) offenders.push(file);
  }
  assert.deepEqual(offenders, [], "dangerouslySetInnerHTML introduced in the current React app — any LLM/fact-graph text reaching it would be executable HTML, not escaped JSX text");
});

// --- Cross-campaign data isolation (not authorization — see audit 3/3 §2.2 for the latent authz gap this does NOT cover) ---

test("isolation: campaign A's fact graph and sessions never leak into campaign B's reads, even sharing one process/registry", async () => {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-isolation-"));
  try {
    const campaign = new CampaignManager(pool, dir);
    const graph = new CampaignGraphManager(pool);
    const a = await campaign.createCampaign("Campaign A");
    const b = await campaign.createCampaign("Campaign B");

    await graph.createNode(a.id, { name: "A-secret", type: "character", description: "belongs to A" });
    await graph.createNode(b.id, { name: "B-secret", type: "character", description: "belongs to B" });

    const loadedA = await graph.load(a.id);
    const loadedB = await graph.load(b.id);
    assert.deepEqual(loadedA.nodes.map((n) => n.name), ["A-secret"]);
    assert.deepEqual(loadedB.nodes.map((n) => n.name), ["B-secret"]);

    const sessions = new SessionRegistry(pool, dir, 600);
    const sessA = sessions.get(a.id);
    const sessB = sessions.get(b.id);
    assert.notEqual(sessA, sessB, "distinct campaignIds must never share one SessionManager instance");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// --- Upload size limit --------------------------------------------------------

test("audio chunk upload beyond the configured max size is rejected with 413, not buffered/accepted", async () => {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-upload-limit-"));
  try {
    const campaign = new CampaignManager(pool, dir);
    const created = await campaign.createCampaign("Upload limit test");
    const app = createServer({
      campaignsDir: dir,
      publicDir: path.resolve("public"),
      pool,
      uploadChunk: async () => { throw new Error("must not be reached — body should be rejected by the size limit first"); },
    } as unknown as ServerDeps);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;
    try {
      const oversized = Buffer.alloc(config.maxChunkUploadBytes + 1);
      Buffer.from([0x1a, 0x45, 0xdf, 0xa3]).copy(oversized);
      const res = await fetch(`${base}/api/campaigns/${created.id}/sessions/${randomUUID()}/chunks`, {
        method: "POST",
        headers: { "Content-Type": "audio/webm" },
        body: oversized,
      });
      assert.equal(res.status, 413);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
