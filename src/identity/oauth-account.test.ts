import { test } from "node:test";
import assert from "node:assert/strict";
import { linkOrCreateOauthAccount, listLinkedOauthProviders } from "./oauth-account.js";
import { testPool } from "../testing/test-db.js";

test("linkOrCreateOauthAccount creates a fresh verified account on first sign-in", async () => {
  const pool = await testPool();
  const email = `fresh-${crypto.randomUUID()}@example.test`;
  const accountId = await linkOrCreateOauthAccount(pool, "google", crypto.randomUUID(), email);
  const row = await pool.query<{ email: string; email_verified_at: Date | null }>("SELECT email, email_verified_at FROM accounts WHERE id = $1", [accountId]);
  assert.equal(row.rows[0].email, email);
  assert.ok(row.rows[0].email_verified_at, "a freshly created OAuth account is verified immediately");
});

test("linkOrCreateOauthAccount is idempotent for the same (provider, providerUserId)", async () => {
  const pool = await testPool();
  const email = `repeat-${crypto.randomUUID()}@example.test`;
  const sub = crypto.randomUUID();
  const first = await linkOrCreateOauthAccount(pool, "google", sub, email);
  const second = await linkOrCreateOauthAccount(pool, "google", sub, email);
  assert.equal(first, second);
});

test("linkOrCreateOauthAccount adopts an existing account only when its email is already verified", async () => {
  const pool = await testPool();
  const email = `verified-${crypto.randomUUID()}@example.test`;
  const existing = await pool.query<{ id: string }>("INSERT INTO accounts (email, email_verified_at) VALUES ($1, now()) RETURNING id", [email]);
  const existingId = Number(existing.rows[0].id);

  const linkedId = await linkOrCreateOauthAccount(pool, "github", `gh-${crypto.randomUUID()}`, email);
  assert.equal(linkedId, existingId, "a provider identity presenting an already-verified matching email adopts that account, not a new one");
});

test("linkOrCreateOauthAccount never merges into an account whose matching email is unverified — a new account is created instead", async () => {
  const pool = await testPool();
  const email = `unverified-${crypto.randomUUID()}@example.test`;
  const squatter = await pool.query<{ id: string }>("INSERT INTO accounts (email, email_verified_at) VALUES ($1, NULL) RETURNING id", [email]);
  const squatterId = Number(squatter.rows[0].id);

  const linkedId = await linkOrCreateOauthAccount(pool, "google", crypto.randomUUID(), email);
  assert.notEqual(linkedId, squatterId, "an unverified account must never be a takeover target for someone presenting the same address via OAuth");
});

test("linkOrCreateOauthAccount links two providers presenting the same verified email to one account", async () => {
  const pool = await testPool();
  const email = `dual-${crypto.randomUUID()}@example.test`;
  const viaGoogle = await linkOrCreateOauthAccount(pool, "google", crypto.randomUUID(), email);
  const viaGithub = await linkOrCreateOauthAccount(pool, "github", `gh-${crypto.randomUUID()}`, email);
  assert.equal(viaGoogle, viaGithub);

  const linked = await listLinkedOauthProviders(pool, viaGoogle);
  assert.deepEqual(linked.map((l) => l.provider).sort(), ["github", "google"]);
});
