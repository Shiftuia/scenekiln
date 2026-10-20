import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { testPool } from "../testing/test-db.js";
import { CampaignManager } from "../campaign/campaign-manager.js";
import { SessionManager } from "../session/session-manager.js";
import { DiskObjectStore } from "../storage/disk-object-store.js";
import { RollcallManager, computeRollcallStatus, HOST_SLOT_ID } from "./rollcall-manager.js";
import type pg from "pg";
import type { ObjectStore } from "../storage/object-store.js";

test("invalid character ids are rejected before storage or database access", async () => {
  let writes = 0;
  let queries = 0;
  const pool = { async query() { queries++; return { rows: [] }; } } as unknown as pg.Pool;
  const store = { async putObject() { writes++; } } as unknown as ObjectStore;
  const rollcall = new RollcallManager(pool, store);
  for (const characterId of ["../x", "../../../../victim-campaign/sessions/1/audio/chunk-001", "x/y", "x\\y", "", "x".repeat(65), "x\n"]) {
    await assert.rejects(() => rollcall.saveSample({ campaignId: "campaign", sessionId: 1, characterId, audio: Buffer.from("x"), mime: "audio/webm", ext: "webm", durationSeconds: 1 }), { name: "InvalidRollcallCharacterIdError" });
    await assert.rejects(() => rollcall.deleteSample(1, characterId), { name: "InvalidRollcallCharacterIdError" });
  }
  assert.equal(writes, 0);
  assert.equal(queries, 0);
});

test("character id validation preserves UUIDs, host slots and safe legacy ids", async () => {
  const pool = { async query() { return { rows: [] }; } } as unknown as pg.Pool;
  const keys: string[] = [];
  const store = { async putObject(key: string) { keys.push(key); } } as unknown as ObjectStore;
  const rollcall = new RollcallManager(pool, store);
  for (const characterId of ["1284d8ca-6b89-4e6f-b227-d6576c0cf018", HOST_SLOT_ID, "char-1", "A_1", "x".repeat(64)]) {
    await rollcall.saveSample({ campaignId: "campaign", sessionId: 1, characterId, audio: Buffer.from("x"), mime: "audio/webm", ext: "webm", durationSeconds: 1 });
    assert.equal(keys.at(-1), `campaign/sessions/1/rollcall/${characterId}.webm`);
  }
});

async function setup() {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-rollcall-"));
  const campaign = new CampaignManager(pool, dir);
  const created = await campaign.createCampaign("Rollcall Test");
  const store = new DiskObjectStore(dir);
  const rollcall = new RollcallManager(pool, store);
  const session = new SessionManager(pool, dir, 10);
  await session.startNew(created.id, 600);
  return { pool, campaign, campaignId: created.id, sessionId: session.dbSessionId!, rollcall, dir, session };
}

test("saveSample then listForSession round-trips one sample per character", async () => {
  const { campaignId, sessionId, rollcall } = await setup();
  await rollcall.saveSample({ campaignId, sessionId, characterId: "char-1", audio: Buffer.from("intro-audio"), mime: "audio/webm", ext: "webm", durationSeconds: 4.2 });
  const samples = await rollcall.listForSession(sessionId);
  assert.equal(samples.length, 1);
  assert.equal(samples[0].characterId, "char-1");
  assert.equal(samples[0].durationSeconds, 4.2);
  assert.equal(samples[0].source, "recorded");
});

test("re-recording a sample for the same character replaces it, not appends", async () => {
  const { campaignId, sessionId, rollcall } = await setup();
  await rollcall.saveSample({ campaignId, sessionId, characterId: "char-1", audio: Buffer.from("first"), mime: "audio/webm", ext: "webm", durationSeconds: 3 });
  await rollcall.saveSample({ campaignId, sessionId, characterId: "char-1", audio: Buffer.from("second-take"), mime: "audio/webm", ext: "webm", durationSeconds: 5 });
  const samples = await rollcall.listForSession(sessionId);
  assert.equal(samples.length, 1);
  assert.equal(samples[0].durationSeconds, 5);
});

test("deleteSample removes the row and the underlying object", async () => {
  const { campaignId, sessionId, rollcall } = await setup();
  await rollcall.saveSample({ campaignId, sessionId, characterId: "char-1", audio: Buffer.from("x"), mime: "audio/webm", ext: "webm", durationSeconds: 2 });
  await rollcall.deleteSample(sessionId, "char-1");
  assert.equal((await rollcall.listForSession(sessionId)).length, 0);
});

test("deleteAllSamples removes every sample for the session and returns the count", async () => {
  const { campaignId, sessionId, rollcall } = await setup();
  await rollcall.saveSample({ campaignId, sessionId, characterId: "char-1", audio: Buffer.from("a"), mime: "audio/webm", ext: "webm", durationSeconds: 2 });
  await rollcall.saveSample({ campaignId, sessionId, characterId: "char-2", audio: Buffer.from("b"), mime: "audio/webm", ext: "webm", durationSeconds: 2 });
  const count = await rollcall.deleteAllSamples(sessionId);
  assert.equal(count, 2);
  assert.equal((await rollcall.listForSession(sessionId)).length, 0);
});

test("computeRollcallStatus: complete only when every roster character has a sample; recording is never blocked by an incomplete rollcall", () => {
  const samples = [
    { characterId: "a", storageKey: "k", mime: "audio/webm", durationSeconds: 1, source: "recorded" as const, createdAt: "" },
    { characterId: "b", storageKey: "k2", mime: "audio/webm", durationSeconds: 1, source: "recorded" as const, createdAt: "" },
  ];
  const partial = computeRollcallStatus(samples, ["a", "b", "c"]);
  assert.equal(partial.recordedCount, 2);
  assert.equal(partial.totalCount, 3);
  assert.equal(partial.complete, false);

  const complete = computeRollcallStatus(samples, ["a", "b"]);
  assert.equal(complete.complete, true);

  const none = computeRollcallStatus([], []);
  assert.equal(none.complete, false);
});

test("reuseFromSession copies every sample from a previous session into a new one, marked source='reused'", async () => {
  const { campaignId, sessionId, rollcall, dir, pool } = await setup();
  await rollcall.saveSample({ campaignId, sessionId, characterId: "char-1", audio: Buffer.from("orig-audio"), mime: "audio/webm", ext: "webm", durationSeconds: 3 });

  const session2 = new SessionManager(pool, dir, 10);
  await session2.startNew(campaignId, 600);
  const toSessionId = session2.dbSessionId!;

  const copied = await rollcall.reuseFromSession({ campaignId, fromSessionId: sessionId, toSessionId });
  assert.equal(copied, 1);
  const samples = await rollcall.listForSession(toSessionId);
  assert.equal(samples.length, 1);
  assert.equal(samples[0].source, "reused");
  assert.equal(samples[0].characterId, "char-1");
});

test("findLatestSessionWithRollcall returns the most recent OTHER session in the campaign that has samples", async () => {
  const { campaignId, sessionId, rollcall, dir, pool } = await setup();
  await rollcall.saveSample({ campaignId, sessionId, characterId: "char-1", audio: Buffer.from("a"), mime: "audio/webm", ext: "webm", durationSeconds: 1 });

  const session2 = new SessionManager(pool, dir, 10);
  await session2.startNew(campaignId, 600);
  const newSessionId = session2.dbSessionId!;

  const latest = await rollcall.findLatestSessionWithRollcall(campaignId, newSessionId);
  assert.equal(latest, Number(sessionId));

  const noneForNoOtherSessions = await rollcall.findLatestSessionWithRollcall(campaignId, sessionId);
  assert.equal(noneForNoOtherSessions, undefined);
});

test("reuseFromSession rejects source session from another campaign (SEC-AUTH-01)", async () => {
  const { campaignId, sessionId, rollcall, dir, pool, campaign } = await setup();
  await rollcall.saveSample({ campaignId, sessionId, characterId: "char-1", audio: Buffer.from("a"), mime: "audio/webm", ext: "webm", durationSeconds: 1 });

  const otherCampaign = await campaign.createCampaign("Other Campaign");
  const otherSession = new SessionManager(pool, dir, 10);
  await otherSession.startNew(otherCampaign.id, 600);
  const otherSessionId = otherSession.dbSessionId!;

  await assert.rejects(
    () => rollcall.reuseFromSession({ campaignId: otherCampaign.id, fromSessionId: sessionId, toSessionId: otherSessionId }),
    { name: "RollcallNotFoundError", status: 404 }
  );
});

