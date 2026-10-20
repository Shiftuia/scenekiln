import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SELF_HOST_OWNER_ID,
  SelfHostIdentityProvider,
  HostedIdentityProvider,
  createIdentityProvider,
  attachOwner,
  resolveAccountId,
  accountIdToOwnerId,
} from "./identity.js";
import { testPool } from "../testing/test-db.js";
import { createSession } from "./session.js";

test("SelfHostIdentityProvider always resolves the implicit constant owner, no config required", async () => {
  const identity = new SelfHostIdentityProvider();
  assert.equal((await identity.currentOwner()).ownerId, SELF_HOST_OWNER_ID);
  assert.equal(SELF_HOST_OWNER_ID, "local");
});

test("HostedIdentityProvider resolves undefined for an unauthenticated request (no cookie), never throws", async () => {
  const pool = await testPool();
  const identity = new HostedIdentityProvider(pool);
  const req = { get: () => undefined } as any;
  assert.equal(await identity.currentOwner(req), undefined);
});

test("HostedIdentityProvider resolves a valid session cookie to the owning account", async () => {
  const pool = await testPool();
  const account = await pool.query<{ id: string }>("INSERT INTO accounts (email) VALUES ($1) RETURNING id", [`identity-${crypto.randomUUID()}@example.test`]);
  const accountId = Number(account.rows[0].id);
  const token = await createSession(pool, accountId);
  const identity = new HostedIdentityProvider(pool);
  const req = { get: () => `dnd_session=${token}` } as any;
  assert.deepEqual(await identity.currentOwner(req), { ownerId: accountIdToOwnerId(accountId) });
});

test("createIdentityProvider defaults unknown/self-host mode to self-host and only picks hosted when asked (with a pool)", async () => {
  const pool = await testPool();
  assert.ok(createIdentityProvider("self-host") instanceof SelfHostIdentityProvider);
  assert.ok(createIdentityProvider("hosted", pool) instanceof HostedIdentityProvider);
  assert.throws(() => createIdentityProvider("hosted"), /requires a database pool/);
});

test("attachOwner middleware sets req.owner from the given provider before calling next", async () => {
  const middleware = attachOwner(new SelfHostIdentityProvider());
  const req = {} as any;
  await new Promise<void>((resolve) => middleware(req, {} as any, () => resolve()));
  assert.deepEqual(req.owner, { ownerId: SELF_HOST_OWNER_ID });
});

test("resolveAccountId round-trips a hosted accounts.id through the ownerId seam", () => {
  assert.equal(resolveAccountId("42"), 42);
  assert.equal(accountIdToOwnerId(42), "42");
  assert.throws(() => resolveAccountId("not-a-number"), /Cannot resolve accounts\.id/);
});
