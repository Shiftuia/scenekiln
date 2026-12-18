/**
 * §2: /chunks/:id/retry must be owner-only (already covered
 * generically by security-route-registry.test.ts) AND refuse with a clear
 * 400 while PAID_CALLS_ENABLED is off — a retry always re-runs at least one
 * billed stage, so queuing it while paid calls are off would only fail
 * later, invisibly, inside processChunk.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { config } from "../config.js";
import { CampaignManager } from "../campaign/campaign-manager.js";
import type { IdentityProvider } from "../identity/identity.js";
import { createServer, type ServerDeps } from "./server.js";
import { testPool, bumpAccountsSequence } from "../testing/test-db.js";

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

test("chunk retry route: 400 with a clear reason while PAID_CALLS_ENABLED is off, never reaches retryChunk", async () => {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-retry-gate-"));
  const originalEnabled = config.paidCallsEnabled;
  try {
    const campaign = new CampaignManager(pool, dir);
    const ownerAccountId = 200001 + Math.floor(Math.random() * 100000);
    await pool.query("INSERT INTO accounts (id, email) OVERRIDING SYSTEM VALUE VALUES ($1, $2) ON CONFLICT (id) DO NOTHING", [ownerAccountId, `owner-${ownerAccountId}@example.test`]);
    await bumpAccountsSequence(pool);
    const created = await campaign.createCampaign("Retry gate test", undefined, String(ownerAccountId));

    let retryChunkCalls = 0;
    const deps: Partial<ServerDeps> = {
      campaign, campaignsDir: dir, publicDir: path.resolve("public"), pool,
      identity: identityAs(String(ownerAccountId)),
      retryChunk: async () => { retryChunkCalls++; return { queued: true }; },
    };

    config.paidCallsEnabled = false;
    {
      const { server, base } = await startServer(deps);
      try {
        const res = await fetch(`${base}/api/campaigns/${created.id}/chunks/chunk-001/retry`, { method: "POST" });
        assert.equal(res.status, 400);
        const body = await res.json();
        assert.match(body.error, /PAID_CALLS_ENABLED/);
        assert.equal(retryChunkCalls, 0, "retryChunk must never run while the gate is off");
      } finally {
        await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
      }
    }

    config.paidCallsEnabled = true;
    {
      const { server, base } = await startServer(deps);
      try {
        const res = await fetch(`${base}/api/campaigns/${created.id}/chunks/chunk-001/retry`, { method: "POST" });
        assert.equal(res.status, 200);
        assert.equal(retryChunkCalls, 1, "retryChunk runs once the gate is on");
      } finally {
        await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
      }
    }
  } finally {
    config.paidCallsEnabled = originalEnabled;
    await rm(dir, { recursive: true, force: true });
  }
});
