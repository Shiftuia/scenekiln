import { test } from "node:test";
import assert from "node:assert/strict";
import { withSessionLock, LOCK_NOT_ACQUIRED } from "./session-lock.js";
import { testPool } from "../testing/test-db.js";
import { CampaignManager } from "../campaign/campaign-manager.js";
import { SessionManager } from "../session/session-manager.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

async function makeSessionDbId(pool: Awaited<ReturnType<typeof testPool>>): Promise<number> {
  const base = await mkdtemp(path.join(tmpdir(), "dnd-session-lock-"));
  const campaign = new CampaignManager(pool, base);
  const created = await campaign.createCampaign("Session Lock Test");
  const session = new SessionManager(pool, base, 10);
  await session.startNew(created.id, 10);
  const dbSessionId = session.dbSessionId!;
  session.endSession("test setup");
  await session.flush();
  await rm(base, { recursive: true, force: true });
  return dbSessionId;
}

test("withSessionLock lets a solo caller run and releases the lock afterwards", async () => {
  const pool = await testPool();
  const sessionDbId = await makeSessionDbId(pool);

  const result = await withSessionLock(pool, sessionDbId, async () => "ran");
  assert.equal(result, "ran");

  // The lock must be released — a second call must also be able to run.
  const second = await withSessionLock(pool, sessionDbId, async () => "ran again");
  assert.equal(second, "ran again");
});

test("withSessionLock returns undefined without running fn when the lock is already held by another connection", async () => {
  const pool = await testPool();
  const sessionDbId = await makeSessionDbId(pool);

  let releaseHolder: (() => void) | undefined;
  const holderDone = new Promise<void>((resolve) => { releaseHolder = resolve; });
  let insideHolder = false;
  const holderPromise = withSessionLock(pool, sessionDbId, async () => {
    insideHolder = true;
    await holderDone;
  });
  // Give the holder a moment to actually take the lock before the contender tries.
  while (!insideHolder) await new Promise((r) => setTimeout(r, 5));

  let contenderRan = false;
  const contenderResult = await withSessionLock(pool, sessionDbId, async () => { contenderRan = true; });
  assert.equal(contenderResult, LOCK_NOT_ACQUIRED);
  assert.equal(contenderRan, false);

  releaseHolder!();
  await holderPromise;
});

test("withSessionLock distinguishes a successful fn() that resolves to undefined from a lock that wasn't acquired", async () => {
  // Regression for a real bug: chunk-process-job.ts's fn (processChunk)
  // returns Promise<void>, so a solo caller's *successful* run resolved to
  // undefined too — indistinguishable from "lock not acquired" when both
  // were represented as plain `undefined`, which made every successful
  // chunk.process job throw a spurious "locked by another run" error and
  // get retried by pg-boss.
  const pool = await testPool();
  const sessionDbId = await makeSessionDbId(pool);

  const result = await withSessionLock(pool, sessionDbId, async () => undefined);
  assert.equal(result, undefined);
  assert.notEqual(result, LOCK_NOT_ACQUIRED);
});

test("withSessionLock scopes the lock to sessionDbId — a different session's lock doesn't block", async () => {
  const pool = await testPool();
  const sessionA = await makeSessionDbId(pool);
  const sessionB = await makeSessionDbId(pool);

  let releaseHolder: (() => void) | undefined;
  const holderDone = new Promise<void>((resolve) => { releaseHolder = resolve; });
  let insideHolder = false;
  const holderPromise = withSessionLock(pool, sessionA, async () => {
    insideHolder = true;
    await holderDone;
  });
  while (!insideHolder) await new Promise((r) => setTimeout(r, 5));

  const otherResult = await withSessionLock(pool, sessionB, async () => "unblocked");
  assert.equal(otherResult, "unblocked");

  releaseHolder!();
  await holderPromise;
});
