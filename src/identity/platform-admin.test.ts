import { test } from "node:test";
import assert from "node:assert/strict";
import { reconcilePlatformAdmins, reconcilePlatformAdminForAccount } from "./platform-admin.js";
import { SELF_HOST_ACCOUNT_ID } from "./identity.js";
import { testPool } from "../testing/test-db.js";

async function createAccount(pool: Awaited<ReturnType<typeof testPool>>, email: string, role: "user" | "platform_admin" = "user"): Promise<number> {
  const result = await pool.query<{ id: string }>("INSERT INTO accounts (email, role) VALUES ($1, $2) RETURNING id", [email, role]);
  return Number(result.rows[0].id);
}

async function roleOf(pool: Awaited<ReturnType<typeof testPool>>, accountId: number): Promise<string> {
  const result = await pool.query<{ role: string }>("SELECT role FROM accounts WHERE id = $1", [accountId]);
  return result.rows[0].role;
}

test("reconcilePlatformAdmins promotes an account whose email is in the list", async () => {
  const pool = await testPool();
  const email = `admin-${crypto.randomUUID()}@example.test`;
  const accountId = await createAccount(pool, email);
  await reconcilePlatformAdmins(pool, [email]);
  assert.equal(await roleOf(pool, accountId), "platform_admin");
});

test("reconcilePlatformAdmins demotes an account no longer in the list", async () => {
  const pool = await testPool();
  const email = `demoted-${crypto.randomUUID()}@example.test`;
  const accountId = await createAccount(pool, email, "platform_admin");
  await reconcilePlatformAdmins(pool, []);
  assert.equal(await roleOf(pool, accountId), "user");
});

test("reconcilePlatformAdmins never touches the reserved self-host account (id 1)", async () => {
  const pool = await testPool();
  assert.equal(await roleOf(pool, SELF_HOST_ACCOUNT_ID), "platform_admin", "seeded by migrations/0005");
  await reconcilePlatformAdmins(pool, []);
  assert.equal(await roleOf(pool, SELF_HOST_ACCOUNT_ID), "platform_admin", "must stay platform_admin regardless of the config list");
});

test("reconcilePlatformAdminForAccount promotes/demotes a single account per its current email", async () => {
  const pool = await testPool();
  const email = `single-${crypto.randomUUID()}@example.test`;
  const accountId = await createAccount(pool, email);
  const client = await pool.connect();
  try {
    await reconcilePlatformAdminForAccount(client, accountId, email, [email]);
    assert.equal(await roleOf(pool, accountId), "platform_admin");
    await reconcilePlatformAdminForAccount(client, accountId, email, []);
    assert.equal(await roleOf(pool, accountId), "user");
  } finally {
    client.release();
  }
});

test("reconcilePlatformAdminForAccount is a no-op for the reserved self-host account", async () => {
  const pool = await testPool();
  const client = await pool.connect();
  try {
    await reconcilePlatformAdminForAccount(client, SELF_HOST_ACCOUNT_ID, "irrelevant@example.test", []);
    assert.equal(await roleOf(pool, SELF_HOST_ACCOUNT_ID), "platform_admin");
  } finally {
    client.release();
  }
});
