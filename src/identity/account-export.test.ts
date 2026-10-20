import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { CampaignManager } from "../campaign/campaign-manager.js";
import { BillingLedger } from "../billing/ledger.js";
import { recordConsent } from "../privacy/consent.js";
import { testPool } from "../testing/test-db.js";
import { exportAccountArchive } from "./account-export.js";

async function freshAccountId(pool: Awaited<ReturnType<typeof testPool>>): Promise<number> {
  const email = `export-${crypto.randomUUID()}@example.test`;
  const row = await pool.query<{ id: string }>(
    "INSERT INTO accounts (email, email_verified_at) VALUES ($1, now()) RETURNING id",
    [email],
  );
  return Number(row.rows[0].id);
}

test("exportAccountArchive throws on an unknown account rather than returning an empty archive", async () => {
  const pool = await testPool();
  const billing = new BillingLedger(pool);
  await assert.rejects(() => exportAccountArchive(pool, billing, 999_999_999), /Unknown account/);
});

test("exportAccountArchive includes every campaign membership (owned and joined) with the correct role and isOwner flag, but not another member's campaign content", async () => {
  const pool = await testPool();
  const billing = new BillingLedger(pool);
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-export-"));
  try {
    const campaignMgr = new CampaignManager(pool, dir);
    const ownerId = await freshAccountId(pool);
    const viewerId = await freshAccountId(pool);
    const owned = await campaignMgr.createCampaign("Owned Campaign", undefined, String(ownerId));

    // viewer joins as a non-owner member
    await pool.query("INSERT INTO memberships (campaign_id, account_id, role) VALUES ($1, $2, 'viewer')", [owned.id, viewerId]);

    const viewerExport = await exportAccountArchive(pool, billing, viewerId);
    assert.equal(viewerExport.campaigns.length, 1);
    assert.equal(viewerExport.campaigns[0].id, owned.id);
    assert.equal(viewerExport.campaigns[0].role, "viewer");
    assert.equal(viewerExport.campaigns[0].isOwner, false, "a non-owner member's export must not claim ownership of someone else's campaign");
    // The export is account-identity-scoped: no session/transcript/image content, only membership metadata.
    assert.ok(!("sessions" in viewerExport.campaigns[0]), "campaign content (sessions/media) belongs to the per-campaign export, not the account export");

    const ownerExport = await exportAccountArchive(pool, billing, ownerId);
    assert.equal(ownerExport.campaigns.length, 1);
    assert.equal(ownerExport.campaigns[0].isOwner, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("exportAccountArchive's billing ledgerEntries reflects the real ledger, not a placeholder", async () => {
  const pool = await testPool();
  const billing = new BillingLedger(pool);
  const accountId = await freshAccountId(pool);
  await billing.grantPromo({
    accountId, amountMicrosUsd: 5_000_000, reason: "welcome credit", issuedByAccountId: accountId, idempotencyKey: crypto.randomUUID(),
  });

  const result = await exportAccountArchive(pool, billing, accountId);
  assert.equal(result.billing.ledgerEntries.length, 1);
  assert.equal((result.billing.ledgerEntries[0] as { reason: string }).reason, "promo_grant");
});

test("exportAccountArchive includes recorded consent confirmations, scoped to this account's own campaigns", async () => {
  const pool = await testPool();
  const billing = new BillingLedger(pool);
  const dir = await mkdtemp(path.join(tmpdir(), "dnd-export-consent-"));
  try {
    const campaignMgr = new CampaignManager(pool, dir);
    const accountId = await freshAccountId(pool);
    const campaign = await campaignMgr.createCampaign("Consent Campaign", undefined, String(accountId));
    await recordConsent(pool, campaign.id, accountId);

    const result = await exportAccountArchive(pool, billing, accountId);
    assert.equal(result.recordingConsents.length, 1);
    assert.equal(result.recordingConsents[0].campaignId, campaign.id);
    assert.equal(result.recordingConsents[0].policyVersion, "1");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
