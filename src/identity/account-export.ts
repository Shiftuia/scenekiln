import type pg from "pg";
import type { BillingLedger } from "../billing/ledger.js";

export interface AccountExport {
  exportedAt: string;
  account: { id: number; email: string | null; role: string; createdAt: string };
  campaigns: { id: string; name: string; role: string; isOwner: boolean; createdAt: string }[];
  billing: { ledgerEntries: unknown[] };
  recordingConsents: { campaignId: string; policyVersion: string; confirmedAt: string }[];
}

/**
 * GDPR account export (§7 item 12): everything ABOUT the account in one
 * machine-readable document — account identity, every campaign membership
 * (not full campaign content: that's the existing per-campaign
 * `/api/campaigns/:id/export`, which the person already has access to and
 * can pull separately), the full billing ledger, and recorded consent
 * confirmations. Deliberately excludes campaign audio/transcripts/images —
 * those belong to the campaign export, and a viewer-role member here
 * shouldn't get another member's campaign content bundled into their own
 * account export.
 */
export async function exportAccountArchive(pool: pg.Pool, billing: BillingLedger, accountId: number): Promise<AccountExport> {
  const account = await pool.query<{ id: string; email: string | null; role: string; created_at: Date }>(
    "SELECT id, email, role, created_at FROM accounts WHERE id = $1", [accountId],
  );
  if (account.rowCount === 0) throw new Error("Unknown account");
  const row = account.rows[0];

  const campaigns = await pool.query<{ id: string; name: string; role: string; owner_account_id: string; created_at: Date }>(
    `SELECT c.id, c.name, m.role, c.owner_account_id, c.created_at
     FROM campaigns c JOIN memberships m ON m.campaign_id = c.id
     WHERE m.account_id = $1 ORDER BY c.created_at ASC`,
    [accountId],
  );

  const consents = await pool.query<{ campaign_id: string; policy_version: string; confirmed_at: Date }>(
    "SELECT campaign_id, policy_version, confirmed_at FROM recording_consents WHERE account_id = $1 ORDER BY confirmed_at ASC",
    [accountId],
  );

  return {
    exportedAt: new Date().toISOString(),
    account: { id: Number(row.id), email: row.email, role: row.role, createdAt: row.created_at.toISOString() },
    campaigns: campaigns.rows.map((c) => ({
      id: c.id, name: c.name, role: c.role, isOwner: c.owner_account_id === String(accountId) || Number(c.owner_account_id) === accountId,
      createdAt: c.created_at.toISOString(),
    })),
    billing: { ledgerEntries: await billing.entries(accountId) },
    recordingConsents: consents.rows.map((c) => ({ campaignId: c.campaign_id, policyVersion: c.policy_version, confirmedAt: c.confirmed_at.toISOString() })),
  };
}
