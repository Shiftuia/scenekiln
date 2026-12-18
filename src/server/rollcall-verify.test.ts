import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type pg from "pg";
import { createServer, type ServerDeps } from "./server.js";
import { SelfHostIdentityProvider, SELF_HOST_OWNER_ID } from "../identity/identity.js";
import { CampaignManager } from "../campaign/campaign-manager.js";
import { RollcallManager, HOST_SLOT_ID } from "../rollcall/rollcall-manager.js";
import { DiskObjectStore } from "../storage/disk-object-store.js";
import { testPool } from "../testing/test-db.js";
import type { TranscriptionProvider } from "../transcription/provider.js";

async function bootServer(pool: pg.Pool, transcriptionMock?: TranscriptionProvider) {
  const dir = await mkdtemp(path.join(tmpdir(), "rollcall-test-boot-"));
  const identity = new SelfHostIdentityProvider();
  const campaign = new CampaignManager(pool, path.join(dir, "campaigns"));
  const objectStore = new DiskObjectStore(path.join(dir, "object-store"));
  const rollcall = new RollcallManager(pool, objectStore);

  const app = createServer({
    campaignsDir: path.join(dir, "campaigns"),
    publicDir: path.resolve("public"),
    identity,
    campaign,
    rollcall,
    objectStore,
    transcription: transcriptionMock,
    pool,
  } as unknown as ServerDeps);

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    base: `http://127.0.0.1:${address.port}`,
    campaign,
    rollcall,
    close: async () => {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("GET /rollcall returns the host slot first (§3)", async () => {
  const pool = await testPool();
  const env = await bootServer(pool);
  try {
    const camp = await env.campaign.createCampaign("Test Camp", "Alex", SELF_HOST_OWNER_ID);
    await env.campaign.addCharacter(camp.id, "Tobin Ash", "warrior", "Taylor");
    const sessRes = await pool.query<{ id: number; slug: string }>(
      `INSERT INTO game_sessions (campaign_id, slug, name, chunk_duration_seconds) VALUES ($1, 's1', 'Session 1', 60) RETURNING id, slug`,
      [camp.id],
    );
    const slug = sessRes.rows[0]!.slug;

    const res = await fetch(`${env.base}/api/campaigns/${camp.id}/sessions/${slug}/rollcall`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.characters.length, 2);
    assert.equal(data.characters[0].id, HOST_SLOT_ID);
    assert.equal(data.characters[0].isHost, true);
    assert.match(data.characters[0].name, /Host/);
    assert.equal(data.characters[1].name, "Tobin Ash");
  } finally {
    await env.close();
  }
});

test("POST /rollcall/verify with action: accept_partial sets verified: partial", async () => {
  const pool = await testPool();
  const env = await bootServer(pool);
  try {
    const camp = await env.campaign.createCampaign("Test Camp 2", "Alex", SELF_HOST_OWNER_ID);
    const sessRes = await pool.query<{ id: number; slug: string }>(
      `INSERT INTO game_sessions (campaign_id, slug, name, chunk_duration_seconds) VALUES ($1, 's2', 'Session 2', 60) RETURNING id, slug`,
      [camp.id],
    );
    const dbId = sessRes.rows[0]!.id;
    const slug = sessRes.rows[0]!.slug;

    const res = await fetch(`${env.base}/api/campaigns/${camp.id}/sessions/${slug}/rollcall/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "accept_partial" }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.verified, "partial");

    const meta = await env.rollcall.getSessionRollcall(dbId);
    assert.equal(meta.verified, "partial");
  } finally {
    await env.close();
  }
});

test("POST /rollcall/verify without paid calls enabled returns unverified status", async () => {
  const pool = await testPool();
  const env = await bootServer(pool);
  try {
    const camp = await env.campaign.createCampaign("Test Camp 3", "Alex", SELF_HOST_OWNER_ID);
    const sessRes = await pool.query<{ id: number; slug: string }>(
      `INSERT INTO game_sessions (campaign_id, slug, name, chunk_duration_seconds) VALUES ($1, 's3', 'Session 3', 60) RETURNING id, slug`,
      [camp.id],
    );
    const dbId = sessRes.rows[0]!.id;
    const slug = sessRes.rows[0]!.slug;

    const res = await fetch(`${env.base}/api/campaigns/${camp.id}/sessions/${slug}/rollcall/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.verified, "unverified");
    assert.match(data.message, /unavailable/);

    const meta = await env.rollcall.getSessionRollcall(dbId);
    assert.equal(meta.verified, "unverified");
  } finally {
    await env.close();
  }
});
