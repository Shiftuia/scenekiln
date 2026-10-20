import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { CampaignManager } from "../campaign/campaign-manager.js";
import { requestAccountDeletion } from "./account-deletion.js";
import { linkOrCreateOauthAccount, listLinkedOauthProviders } from "./oauth-account.js";
import { storeByokApiKey, getByokApiKey } from "../byok/store.js";
import { testPool } from "../testing/test-db.js";

test("requestAccountDeletion removes linked OAuth identities so Google/GitHub sign-in can no longer resurrect the deleted account", async () => {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-account-deletion-"));
  const campaign = new CampaignManager(pool, dir);
  const email = `deleteme-${crypto.randomUUID()}@example.test`;

  const accountId = await linkOrCreateOauthAccount(pool, "google", crypto.randomUUID(), email);
  await requestAccountDeletion(pool, campaign, accountId);

  assert.deepEqual(await listLinkedOauthProviders(pool, accountId), []);
  // Signing in again with the same Google identity must not resolve to the
  // anonymized account — it should mint a fresh one.
  const afterDeletion = await linkOrCreateOauthAccount(pool, "google", crypto.randomUUID(), email);
  assert.notEqual(afterDeletion, accountId);
});

test("requestAccountDeletion removes the account's BYOK OpenRouter key", async () => {
  process.env.BYOK_ENCRYPTION_KEY = "a".repeat(64);
  try {
    const pool = await testPool();
    const dir = await mkdtemp(path.join(tmpdir(), "dnd-account-deletion-"));
    const campaign = new CampaignManager(pool, dir);
    const email = `deleteme-byok-${crypto.randomUUID()}@example.test`;

    const accountId = await linkOrCreateOauthAccount(pool, "google", crypto.randomUUID(), email);
    await storeByokApiKey(pool, accountId, "sk-or-test-secret-key");
    assert.equal(await getByokApiKey(pool, accountId), "sk-or-test-secret-key");

    await requestAccountDeletion(pool, campaign, accountId);

    assert.equal(await getByokApiKey(pool, accountId), undefined);
  } finally {
    delete process.env.BYOK_ENCRYPTION_KEY;
  }
});

test("requestAccountDeletion rolls back atomically on failure, preserving memberships and account (SEC-AUTH-06)", async () => {
  const pool = await testPool();
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-account-deletion-rollback-"));
  const campaign = new CampaignManager(pool, dir);
  const email = `rollback-${crypto.randomUUID()}@example.test`;

  const accountId = await linkOrCreateOauthAccount(pool, "google", crypto.randomUUID(), email);
  // Create a campaign owned by another account where accountId is a player
  const otherAccountId = await linkOrCreateOauthAccount(pool, "google", crypto.randomUUID(), `other-${crypto.randomUUID()}@example.test`);
  const otherCampaign = await campaign.createCampaign("Other Campaign", undefined, String(otherAccountId));
  await pool.query(
    "INSERT INTO memberships (account_id, campaign_id, role) VALUES ($1, $2, 'player')",
    [accountId, otherCampaign.id],
  );

  const wrappedPool = {
    connect: async () => {
      const client = await pool.connect();
      const origQuery = client.query.bind(client);
      client.query = (async (...args: any[]) => {
        const sql = typeof args[0] === "string" ? args[0] : args[0]?.text;
        if (typeof sql === "string" && sql.startsWith("DELETE FROM web_sessions")) {
          throw new Error("Simulated DB failure on web_sessions deletion");
        }
        return (origQuery as any)(...args);
      }) as any;
      return client;
    },
    query: (async (...args: any[]) => {
      const sql = typeof args[0] === "string" ? args[0] : args[0]?.text;
      if (typeof sql === "string" && sql.startsWith("DELETE FROM web_sessions")) {
        throw new Error("Simulated DB failure on web_sessions deletion");
      }
      return (pool.query as any)(...args);
    }) as any,
  } as unknown as import("pg").Pool;

  await assert.rejects(
    () => requestAccountDeletion(wrappedPool, campaign, accountId),
    /Simulated DB failure on web_sessions deletion/,
  );

  // Assert memberships and account email remain intact due to atomic transaction rollback
  const memberships = await pool.query("SELECT * FROM memberships WHERE account_id = $1", [accountId]);
  assert.equal(memberships.rows.length, 1, "Memberships should not be partially deleted on failure");
  const account = await pool.query<{ email: string | null }>("SELECT email FROM accounts WHERE id = $1", [accountId]);
  assert.equal(account.rows[0]?.email, email, "Account email should not be cleared on failed deletion");
});

