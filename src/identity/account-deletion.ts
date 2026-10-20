import type pg from "pg";
import type { CampaignManager } from "../campaign/campaign-manager.js";
import { SELF_HOST_ACCOUNT_ID } from "./identity.js";

export class SelfHostAccountDeletionError extends Error {
  constructor() { super("The self-host account cannot be deleted — self-host has no signup/signin to delete."); }
}

/**
 * GDPR account deletion (see the operator's public-launch readiness note
 * §7 item 12). Not a literal `DELETE FROM accounts`: billing_transactions.account_id
 * is `ON DELETE RESTRICT` by design (financial record — see migrations/0005_billing_audit.sql),
 * so the account row stays and is anonymized instead. What this does:
 *  1. Deletes every campaign this account OWNS — full cascade (characters,
 *     sessions/chunks, facts, media directory) via CampaignManager.deleteCampaign,
 *     the same path admin-routes.ts uses.
 *  2. Drops membership rows on campaigns owned by someone else (leaves those
 *     campaigns and their other members untouched — deleting your own
 *     account must not delete a table you were just a player in).
 *  3. Logs out every session (web_sessions) and clears pending login
 *     invites tied to this account.
 *  4. Deletes the account's BYOK OpenRouter key (byok_keys) — a stored
 *     provider credential is not billing history, and GDPR "forget me"
 *     is not met while it's still decryptable in the DB.
 *  5. Anonymizes the account row itself: email/email_verified_at -> NULL,
 *     role reset to 'user'. billing_transactions/account_balance/audit rows
 *     are left exactly as they are — that's the financial trail the RESTRICT
 *     FK protects, and it carries no name/email once accounts.email is NULL.
 */
export async function requestAccountDeletion(pool: pg.Pool, campaign: CampaignManager, accountId: number): Promise<void> {
  if (accountId === SELF_HOST_ACCOUNT_ID) throw new SelfHostAccountDeletionError();

  const owned = await pool.query<{ id: string }>("SELECT id FROM campaigns WHERE owner_account_id = $1", [accountId]);
  for (const row of owned.rows) await campaign.deleteCampaign(row.id);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const emailRes = await client.query<{ email: string | null }>("SELECT email FROM accounts WHERE id = $1", [accountId]);
    const email = emailRes.rows[0]?.email;

    await client.query("DELETE FROM memberships WHERE account_id = $1", [accountId]);
    await client.query("DELETE FROM web_sessions WHERE account_id = $1", [accountId]);
    await client.query("DELETE FROM invites WHERE account_id = $1", [accountId]);
    // Password-flow invites (email_confirm/password_reset) never set invites.account_id —
    // they're keyed by email only, since no account exists yet at registration time — so a
    // stale unconsumed reset/confirm link for this exact address must be cleared here too,
    // or it would still redeem into a fresh account after deletion.
    if (email) {
      await client.query(
        "DELETE FROM invites WHERE email = $1 AND purpose IN ('email_confirm', 'password_reset') AND consumed_at IS NULL",
        [email],
      );
    }
    // Otherwise Google/GitHub sign-in would still resolve to this "deleted" account
    // and hand it right back to whoever asked for it gone.
    await client.query("DELETE FROM oauth_identities WHERE account_id = $1", [accountId]);
    await client.query("DELETE FROM byok_keys WHERE account_id = $1", [accountId]);
    await client.query(
      // password_hash cleared for the same reason as oauth_identities above — a leftover
      // hash would let someone sign back into a "deleted" account via /api/auth/login.
      "UPDATE accounts SET email = NULL, email_verified_at = NULL, role = 'user', password_hash = NULL WHERE id = $1",
      [accountId],
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
