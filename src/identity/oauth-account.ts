import type pg from "pg";

/** One row per (provider, provider_user_id) -> account. See migrations/0022_oauth_identities.sql for the "why provider id, not email" rationale. */
export type OauthProvider = "google" | "github";

/**
 * Links or creates an account for a verified OAuth identity. The whole
 * "one email = one account, only once verified" rule lives here — this is
 * the single place both providers' callback routes call into, so the rule
 * can't drift between them.
 *
 * Precedence, all inside one transaction:
 *  1. (provider, providerUserId) already linked -> that account. (Someone who
 *     changed their email on the provider side must still land on the same
 *     account — the provider's own subject id is the durable key, not email.)
 *  2. No link yet, but `email` (verified) matches an existing account's
 *     verified email -> link this identity to that account (adopts the
 *     existing account, does not create a new one). An account with a NULL
 *     or *unverified* email is never a merge target — that's exactly the
 *     "unverified squatter takes over a real account by claiming the same
 *     address" hole the card calls out.
 *  3. Neither -> create a fresh account with this email, already verified
 *     (the caller already checked email_verified/primary+verified upstream;
 *     this function trusts that and does not re-derive it), and link it.
 */
export async function linkOrCreateOauthAccount(
  pool: pg.Pool,
  provider: OauthProvider,
  providerUserId: string,
  email: string,
): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const existingLink = await client.query<{ account_id: string }>(
      "SELECT account_id FROM oauth_identities WHERE provider = $1 AND provider_user_id = $2 FOR UPDATE",
      [provider, providerUserId],
    );
    if (existingLink.rows[0]) {
      await client.query("COMMIT");
      return Number(existingLink.rows[0].account_id);
    }

    const emailRow = await client.query<{ id: string; email_verified_at: Date | null }>(
      "SELECT id, email_verified_at FROM accounts WHERE email = $1 FOR UPDATE",
      [email],
    );
    let accountId: number;
    if (emailRow.rows[0] && emailRow.rows[0].email_verified_at) {
      accountId = Number(emailRow.rows[0].id);
    } else {
      if (emailRow.rows[0]) {
        // An unverified account is squatting on this email (e.g. someone registered
        // it without ever confirming). It must never be the merge target — see the
        // function doc — so evict the email from that row (freeing the unique
        // index) rather than adopting it, and mint a genuinely fresh account below.
        await client.query("UPDATE accounts SET email = NULL WHERE id = $1", [emailRow.rows[0].id]);
      }
      const created = await client.query<{ id: string }>(
        "INSERT INTO accounts (email, email_verified_at) VALUES ($1, now()) RETURNING id",
        [email],
      );
      accountId = Number(created.rows[0].id);
    }

    await client.query(
      "INSERT INTO oauth_identities (provider, provider_user_id, account_id) VALUES ($1, $2, $3)",
      [provider, providerUserId, accountId],
    );
    await client.query("COMMIT");
    return accountId;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export interface LinkedOauthProviderRow {
  provider: OauthProvider;
  providerUserId: string;
  createdAt: string;
}

/** Account settings "connected sign-in methods" table — never includes the password sign-in row, that lives in a separate not-yet-built mechanism per the OAuth card's sibling password card. */
export async function listLinkedOauthProviders(pool: pg.Pool, accountId: number): Promise<LinkedOauthProviderRow[]> {
  const result = await pool.query<{ provider: OauthProvider; provider_user_id: string; created_at: Date }>(
    "SELECT provider, provider_user_id, created_at FROM oauth_identities WHERE account_id = $1 ORDER BY created_at",
    [accountId],
  );
  return result.rows.map((r) => ({ provider: r.provider, providerUserId: r.provider_user_id, createdAt: r.created_at.toISOString() }));
}
