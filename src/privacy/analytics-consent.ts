import { createHash } from "node:crypto";
import type pg from "pg";

/**
 * Product analytics opt-in. Tri-state, stored on
 * accounts (migrations/0058_analytics_consent.sql): null = never asked,
 * true/false = explicit answer. Scoped to account, not campaign — unlike
 * recording consent this isn't a per-table agreement, it's "does this
 * person want PostHog following their own clicks".
 */
export interface AnalyticsConsent {
  optIn: boolean | null;
  consentAt: string | null;
  /** Stable pseudonymous PostHog distinct_id — sha256(accountId), never the email. The client only ever identify()s with this. */
  distinctId: string;
}

/** sha256 of the numeric accountId, not the email — identify() in posthog-js never sees anything that round-trips to a real identity on its own. */
function pseudonymousId(accountId: number): string {
  return createHash("sha256").update(String(accountId)).digest("hex");
}

export async function getAnalyticsConsent(pool: pg.Pool, accountId: number): Promise<AnalyticsConsent> {
  const result = await pool.query<{ analytics_opt_in: boolean | null; analytics_consent_at: Date | null }>(
    "SELECT analytics_opt_in, analytics_consent_at FROM accounts WHERE id = $1",
    [accountId],
  );
  const row = result.rows[0];
  return { optIn: row?.analytics_opt_in ?? null, consentAt: row?.analytics_consent_at?.toISOString() ?? null, distinctId: pseudonymousId(accountId) };
}

/** Idempotent set — re-recording the same answer just refreshes consentAt. Withdrawing (optIn: false) is how the "Decline"/"turn off" path works; nothing downstream needs a separate reset call, since public-src's analytics client gate reads this value live on every page load. */
export async function setAnalyticsConsent(pool: pg.Pool, accountId: number, optIn: boolean): Promise<AnalyticsConsent> {
  const result = await pool.query<{ analytics_opt_in: boolean | null; analytics_consent_at: Date | null }>(
    "UPDATE accounts SET analytics_opt_in = $2, analytics_consent_at = now() WHERE id = $1 RETURNING analytics_opt_in, analytics_consent_at",
    [accountId, optIn],
  );
  const row = result.rows[0];
  return { optIn: row.analytics_opt_in, consentAt: row.analytics_consent_at?.toISOString() ?? null, distinctId: pseudonymousId(accountId) };
}
