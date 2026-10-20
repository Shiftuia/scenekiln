import type pg from "pg";

/**
 * Attaches a freshly confirmed password to an account by email — the
 * password-flow analogue of oauth-account.ts's linkOrCreateOauthAccount,
 * same "one email, one account, only once verified" precedence, adapted
 * for a table with no separate identity rows (password lives directly on
 * accounts.password_hash). Only ever called from the email-confirm route,
 * i.e. only once the caller has proven control of the inbox — never from
 * the registration-request handler, so no unverified row can ever squat an
 * email out of this flow (see oauth-account.ts's doc comment on exactly
 * this hole).
 *
 * Precedence, inside one transaction:
 *  1. Existing account with this email, already verified (via OAuth or
 *     magic-link) -> attach the password as an additional sign-in method
 *     on that same account. Does not touch email_verified_at (already set).
 *  2. Existing account with this email, NOT verified -> that row is an
 *     unverified squatter (should only be possible from a bug or a
 *     concurrent path, since nothing else in this app creates one) —
 *     evicted (email set to NULL) rather than adopted, then a fresh
 *     account is created below.
 *  3. No existing row -> a new, already-verified account is created with
 *     this email + password hash.
 */
export async function confirmPasswordRegistration(pool: pg.Pool, email: string, passwordHash: string): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const emailRow = await client.query<{ id: string; email_verified_at: Date | null }>(
      "SELECT id, email_verified_at FROM accounts WHERE email = $1 FOR UPDATE",
      [email],
    );
    let accountId: number;
    if (emailRow.rows[0] && emailRow.rows[0].email_verified_at) {
      accountId = Number(emailRow.rows[0].id);
      await client.query("UPDATE accounts SET password_hash = $1 WHERE id = $2", [passwordHash, accountId]);
    } else {
      if (emailRow.rows[0]) {
        await client.query("UPDATE accounts SET email = NULL WHERE id = $1", [emailRow.rows[0].id]);
      }
      const created = await client.query<{ id: string }>(
        "INSERT INTO accounts (email, email_verified_at, password_hash) VALUES ($1, now(), $2) RETURNING id",
        [email, passwordHash],
      );
      accountId = Number(created.rows[0].id);
    }
    await client.query("COMMIT");
    return accountId;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

