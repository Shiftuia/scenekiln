/**
 * Integration coverage for the campaign-membership gate (src/identity/membership.ts).
 * Companion to security-route-registry.test.ts (which proves every route has
 * a documented posture) — this proves the posture is actually enforced:
 * a stranger gets 404 (not 403 — see membership.ts doc comment) on every
 * route class, a player cannot do what an owner can, a viewer cannot write
 * or ask the graph, the campaign list never leaks someone else's campaign,
 * and the SSE stream never opens for a non-member.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { CampaignManager } from "../campaign/campaign-manager.js";
import type { IdentityProvider } from "../identity/identity.js";
import { createServer, type ServerDeps } from "./server.js";
import { testPool, bumpAccountsSequence } from "../testing/test-db.js";

/** Test-only identity provider: every request is whoever the test currently wants to be — lets one server instance play "owner", "player", "viewer" and "stranger" across the same campaign without real magic-link sessions. */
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

test("campaign membership gate: stranger gets 404 across route classes; owner/player/viewer roles are enforced; campaign list and SSE never leak a foreign campaign", async () => {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-membership-"));
  try {
    const campaign = new CampaignManager(pool, dir);
    // Distinct hosted-style account ids so each role is a real, different accounts.id.
    const ownerAccountId = 100001 + Math.floor(Math.random() * 100000);
    const playerAccountId = ownerAccountId + 1;
    const viewerAccountId = ownerAccountId + 2;
    const strangerAccountId = ownerAccountId + 3;
    await pool.query(
      "INSERT INTO accounts (id, email) OVERRIDING SYSTEM VALUE VALUES ($1, $2), ($3, $4), ($5, $6), ($7, $8) ON CONFLICT (id) DO NOTHING",
      [ownerAccountId, `owner-${ownerAccountId}@example.test`, playerAccountId, `player-${playerAccountId}@example.test`,
        viewerAccountId, `viewer-${viewerAccountId}@example.test`, strangerAccountId, `stranger-${strangerAccountId}@example.test`],
    );
    await bumpAccountsSequence(pool);
    const created = await campaign.createCampaign("Membership test", undefined, String(ownerAccountId));
    await pool.query("INSERT INTO memberships (campaign_id, account_id, role) VALUES ($1, $2, 'player'), ($1, $3, 'viewer')", [created.id, playerAccountId, viewerAccountId]);

    const deps: Partial<ServerDeps> = {
      campaign, campaignsDir: dir, publicDir: path.resolve("public"), pool,
      startSession: async () => {}, continueSession: async () => {}, deleteSession: async () => {},
    };

    // --- stranger: 404 on every route class, never 403 (existence must not leak) ---
    {
      const { server, base } = await startServer({ ...deps, identity: identityAs(String(strangerAccountId)) });
      try {
        const get = await fetch(`${base}/api/campaigns/${created.id}`);
        assert.equal(get.status, 404);
        const write = await fetch(`${base}/api/campaigns/${created.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: "{}" });
        assert.equal(write.status, 404);
        const state = await fetch(`${base}/api/state?campaignId=${created.id}`);
        assert.equal(state.status, 404);
      } finally {
        await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
      }
    }

    // --- malformed campaignId: 400 before any membership lookup ---
    {
      const { server, base } = await startServer({ ...deps, identity: identityAs(String(ownerAccountId)) });
      try {
        const res = await fetch(`${base}/api/campaigns/not-a-uuid`);
        assert.equal(res.status, 400);
      } finally {
        await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
      }
    }

    // --- player: can read and ask the graph, cannot do owner-only writes ---
    {
      const { server, base } = await startServer({ ...deps, identity: identityAs(String(playerAccountId)) });
      try {
        const get = await fetch(`${base}/api/campaigns/${created.id}`);
        assert.equal(get.status, 200);
        const write = await fetch(`${base}/api/campaigns/${created.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: "{}" });
        assert.equal(write.status, 403);
        const startSession = await fetch(`${base}/api/campaigns/${created.id}/sessions/start`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
        assert.equal(startSession.status, 403);
      } finally {
        await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
      }
    }

    // --- viewer: can read, cannot ask the graph (player+), cannot write ---
    {
      const { server, base } = await startServer({ ...deps, identity: identityAs(String(viewerAccountId)), askCampaignGraph: async () => ({ answer: "n/a", costUsd: null }) });
      try {
        const get = await fetch(`${base}/api/campaigns/${created.id}`);
        assert.equal(get.status, 200);
        const ask = await fetch(`${base}/api/campaigns/${created.id}/graph/ask`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ question: "who?" }) });
        assert.equal(ask.status, 403);
        const write = await fetch(`${base}/api/campaigns/${created.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: "{}" });
        assert.equal(write.status, 403);
      } finally {
        await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
      }
    }

    // --- GET /api/campaigns filters to the caller's own memberships ---
    {
      const otherCreated = await campaign.createCampaign("Someone else's campaign", undefined, String(strangerAccountId));
      const { server, base } = await startServer({ ...deps, identity: identityAs(String(ownerAccountId)) });
      try {
        const list = await (await fetch(`${base}/api/campaigns`)).json() as { id: string }[];
        const ids = list.map(c => c.id);
        assert.ok(ids.includes(created.id), "owner must see their own campaign");
        assert.ok(!ids.includes(otherCreated.id), "owner must never see a stranger's campaign");
      } finally {
        await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
      }
    }

    // --- SSE (/events) never opens for a non-member ---
    {
      const { SessionRegistry } = await import("../session/session-manager.js");
      const sessions = new SessionRegistry(pool, dir, 600);
      const { server, base } = await startServer({ ...deps, sessions, identity: identityAs(String(strangerAccountId)) });
      try {
        const res = await fetch(`${base}/events?campaignId=${created.id}`);
        assert.equal(res.status, 404);
        assert.notEqual(res.headers.get("content-type"), "text/event-stream");
      } finally {
        await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
