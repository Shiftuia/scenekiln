import type pg from "pg";

/**
 * Bump this whenever the consent copy (public-src's ConsentDialog + the
 * text mirrored in privacy.ts docs) materially changes what a "yes" means.
 * A confirmation recorded under an old version does not satisfy a newer
 * one — see migrations/0020_privacy.sql's UNIQUE(campaign_id, account_id,
 * policy_version).
 */
export const CONSENT_POLICY_VERSION = "1";

/**
 * True if the campaign's owner has confirmed the current-version recording
 * consent for this campaign. Scoped to campaign, not account: the same
 * person running two campaigns (e.g. two different tables) must confirm
 * separately, since "everyone at the table agreed" is a per-table fact.
 */
export async function hasRecordingConsent(pool: pg.Pool, campaignId: string, accountId: number): Promise<boolean> {
  const result = await pool.query(
    "SELECT 1 FROM recording_consents WHERE campaign_id = $1 AND account_id = $2 AND policy_version = $3",
    [campaignId, accountId, CONSENT_POLICY_VERSION],
  );
  return (result.rowCount ?? 0) > 0;
}

/** Idempotent: re-confirming the same (campaign, account, version) is a no-op, not a duplicate row. */
export async function recordConsent(pool: pg.Pool, campaignId: string, accountId: number): Promise<void> {
  await pool.query(
    "INSERT INTO recording_consents (campaign_id, account_id, policy_version) VALUES ($1, $2, $3) ON CONFLICT (campaign_id, account_id, policy_version) DO NOTHING",
    [campaignId, accountId, CONSENT_POLICY_VERSION],
  );
}
