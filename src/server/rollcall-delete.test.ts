/**
 * §1: DELETE .../rollcall/:characterId and DELETE
 * .../rollcall both exist, are owner-only, actually remove the row + the
 * underlying object, and reset session verification back to "unverified"
 * so the "N of M" triangle and the old verify result don't lie about what's
 * still recorded.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { once } from "node:events";
import { createServer, type ServerDeps } from "./server.js";
import { testPool, bumpAccountsSequence } from "../testing/test-db.js";
import { CampaignManager } from "../campaign/campaign-manager.js";
import { SessionManager } from "../session/session-manager.js";
import { DiskObjectStore } from "../storage/disk-object-store.js";
import { RollcallManager } from "../rollcall/rollcall-manager.js";
import type { IdentityProvider } from "../identity/identity.js";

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

async function setup() {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-rollcall-delete-"));
  const campaign = new CampaignManager(pool, dir);
  const created = await campaign.createCampaign("Rollcall Delete Test");
  const store = new DiskObjectStore(dir);
  const rollcall = new RollcallManager(pool, store);
  const session = new SessionManager(pool, dir, 600);
  await session.startNew(created.id, 600);
  return { pool, dir, campaign, campaignId: created.id, sessionId: session.sessionId!, dbSessionId: session.dbSessionId!, rollcall, store };
}

test("rollcall POST and DELETE reject decoded character path traversal with 400", async () => {
  const { pool, dir, campaign, campaignId, sessionId, dbSessionId, rollcall, store } = await setup();
  const { server, base } = await startServer({ campaign, campaignsDir: dir, publicDir: path.resolve("public"), pool, rollcall, objectStore: store });
  try {
    for (const method of ["POST", "DELETE"]) {
      const res = await fetch(`${base}/api/campaigns/${campaignId}/sessions/${sessionId}/rollcall/..%2Fx`, {
        method,
        ...(method === "POST" ? { headers: { "content-type": "audio/webm" }, body: Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x00]) } : {}),
      });
      assert.equal(res.status, 400, method);
      assert.equal((await res.json()).ok, false);
    }
    assert.deepEqual(await rollcall.listForSession(dbSessionId), []);
    assert.deepEqual(await store.listObjects(campaignId), []);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("DELETE one sample: removes the row and object, resets verification, non-owner gets 403", async () => {
  const { pool, dir, campaign, campaignId, sessionId, dbSessionId, rollcall, store } = await setup();
  try {
    await rollcall.saveSample({ campaignId, sessionId: dbSessionId, characterId: "c1", audio: Buffer.from("intro"), mime: "audio/webm", ext: "webm", durationSeconds: 4 });
    await rollcall.setSessionVerification(dbSessionId, "failed", [{ kind: "unrecognized", message: "x" }]);

    const deps: Partial<ServerDeps> = { campaign, campaignsDir: dir, publicDir: path.resolve("public"), pool, rollcall, objectStore: store };

    // non-owner (player) is rejected
    {
      const strangerAccountId = 900001 + Math.floor(Math.random() * 100000);
      await pool.query("INSERT INTO accounts (id, email) OVERRIDING SYSTEM VALUE VALUES ($1, $2) ON CONFLICT (id) DO NOTHING", [strangerAccountId, `player-${strangerAccountId}@example.test`]);
      await bumpAccountsSequence(pool);
      await pool.query("INSERT INTO memberships (campaign_id, account_id, role) VALUES ($1, $2, 'player') ON CONFLICT DO NOTHING", [campaignId, strangerAccountId]);
      const { server, base } = await startServer({ ...deps, identity: identityAs(String(strangerAccountId)) });
      try {
        const res = await fetch(`${base}/api/campaigns/${campaignId}/sessions/${sessionId}/rollcall/c1`, { method: "DELETE" });
        assert.equal(res.status, 403);
      } finally {
        await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
      }
    }

    const samplesBefore = await rollcall.listForSession(dbSessionId);
    assert.equal(samplesBefore.length, 1);
    const storageKey = samplesBefore[0].storageKey;

    const { server, base } = await startServer(deps);
    try {
      const res = await fetch(`${base}/api/campaigns/${campaignId}/sessions/${sessionId}/rollcall/c1`, { method: "DELETE" });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ok, true);

      const samplesAfter = await rollcall.listForSession(dbSessionId);
      assert.equal(samplesAfter.length, 0, "sample row removed");

      await assert.rejects(() => store.getObjectStream(storageKey), "underlying object must be deleted too");

      const meta = await rollcall.getSessionRollcall(dbSessionId);
      assert.equal(meta.verified, "unverified", "deleting a sample must reset verification");
    } finally {
      await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("DELETE all: removes every sample for the session, resets verification, leaves other sessions untouched", async () => {
  const { pool, dir, campaign, campaignId, sessionId, dbSessionId, rollcall } = await setup();
  try {
    await rollcall.saveSample({ campaignId, sessionId: dbSessionId, characterId: "c1", audio: Buffer.from("a"), mime: "audio/webm", ext: "webm", durationSeconds: 3 });
    await rollcall.saveSample({ campaignId, sessionId: dbSessionId, characterId: "c2", audio: Buffer.from("b"), mime: "audio/webm", ext: "webm", durationSeconds: 3 });
    await rollcall.setSessionVerification(dbSessionId, "ok");

    const otherSession = new SessionManager(pool, dir, 600);
    await otherSession.startNew(campaignId, 600);
    await rollcall.saveSample({ campaignId, sessionId: otherSession.dbSessionId!, characterId: "c1", audio: Buffer.from("other"), mime: "audio/webm", ext: "webm", durationSeconds: 3 });

    const deps: Partial<ServerDeps> = { campaign, campaignsDir: dir, publicDir: path.resolve("public"), pool, rollcall };
    const { server, base } = await startServer(deps);
    try {
      const res = await fetch(`${base}/api/campaigns/${campaignId}/sessions/${sessionId}/rollcall`, { method: "DELETE" });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.count, 2);

      assert.equal((await rollcall.listForSession(dbSessionId)).length, 0);
      assert.equal((await rollcall.listForSession(otherSession.dbSessionId!)).length, 1, "a different session's samples must be untouched");

      const meta = await rollcall.getSessionRollcall(dbSessionId);
      assert.equal(meta.verified, "unverified");
    } finally {
      await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("GET .../rollcall includes a per-slot templated phrase that is not the old shared hardcoded line", async () => {
  const { pool, dir, campaign, campaignId, sessionId } = await setup();
  try {
    await campaign.addCharacter(campaignId, "Tobin Ash", "", "Alex");
    const store = new DiskObjectStore(dir);
    const rollcall = new RollcallManager(pool, store);
    const deps: Partial<ServerDeps> = { campaign, campaignsDir: dir, publicDir: path.resolve("public"), pool, rollcall };
    const { server, base } = await startServer(deps);
    try {
      const res = await fetch(`${base}/api/campaigns/${campaignId}/sessions/${sessionId}/rollcall`);
      assert.equal(res.status, 200);
      const body = await res.json();
      const turSlot = body.characters.find((c: { name: string }) => c.name === "Tobin Ash");
      assert.ok(turSlot);
      assert.match(turSlot.phrase, /Tobin Ash/);
      assert.notEqual(turSlot.phrase, "My name is Alex, I play Tobin.");
      const host = body.characters.find((c: { isHost?: boolean }) => c.isHost);
      assert.ok(host);
      assert.ok(host.phrase.split(/\s+/).length >= 5, "host phrase must be at least 5 words");
    } finally {
      await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
