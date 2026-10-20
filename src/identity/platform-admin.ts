import type pg from "pg";
import { SELF_HOST_ACCOUNT_ID } from "./identity.js";

/**
 * DND_HELPER_PLATFORM_ADMIN_EMAILS is the single source of truth for who
 * holds the hosted-mode `platform_admin` role — there is no in-app way to
 * grant it. Called once at boot (hosted mode only) so the DB always matches
 * the config after a restart, and per-login (see auth-routes.ts) so a role
 * change takes effect without waiting for a restart.
 *
 * The reserved self-host account (id 1, no email) is excluded: it predates
 * hosted mode and its `platform_admin` row (migrations/0005) is left as-is,
 * matching the card's decision to not touch self-host state.
 */
export async function reconcilePlatformAdmins(pool: pg.Pool, platformAdminEmails: string[]): Promise<void> {
  await pool.query(
    `UPDATE accounts SET role = 'platform_admin'
     WHERE id != $1 AND email IS NOT NULL AND lower(email) = ANY($2) AND role != 'platform_admin'`,
    [SELF_HOST_ACCOUNT_ID, platformAdminEmails],
  );
  await pool.query(
    `UPDATE accounts SET role = 'user'
     WHERE id != $1 AND role = 'platform_admin' AND (email IS NULL OR NOT (lower(email) = ANY($2)))`,
    [SELF_HOST_ACCOUNT_ID, platformAdminEmails],
  );
}

/** Same reconciliation, scoped to one just-logged-in account, inside the caller's transaction. */
export async function reconcilePlatformAdminForAccount(client: pg.PoolClient, accountId: number, email: string, platformAdminEmails: string[]): Promise<void> {
  if (accountId === SELF_HOST_ACCOUNT_ID) return;
  const role = platformAdminEmails.includes(email.toLowerCase()) ? "platform_admin" : "user";
  await client.query("UPDATE accounts SET role = $2 WHERE id = $1", [accountId, role]);
}
