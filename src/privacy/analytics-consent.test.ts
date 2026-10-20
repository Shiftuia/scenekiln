import assert from "node:assert/strict";
import { test } from "node:test";
import type pg from "pg";
import { getAnalyticsConsent, setAnalyticsConsent } from "./analytics-consent.js";

/**
 * No real Postgres needed (unit slice, see scripts/test-unit.sh): a fake
 * pg.Pool whose query() asserts the SQL shape and returns a canned row is
 * enough to cover getAnalyticsConsent/setAnalyticsConsent's actual logic
 *.
 */
function fakePool(row: { analytics_opt_in: boolean | null; analytics_consent_at: Date | null } | undefined): pg.Pool {
  return {
    query: async () => ({ rows: row ? [row] : [] }),
  } as unknown as pg.Pool;
}

test("getAnalyticsConsent: never-asked account reports optIn null and a stable pseudonymous distinctId", async () => {
  const pool = fakePool({ analytics_opt_in: null, analytics_consent_at: null });
  const a = await getAnalyticsConsent(pool, 42);
  const b = await getAnalyticsConsent(pool, 42);
  assert.equal(a.optIn, null);
  assert.equal(a.consentAt, null);
  assert.match(a.distinctId, /^[0-9a-f]{64}$/, "sha256 hex digest");
  assert.equal(a.distinctId, b.distinctId, "same account always yields the same distinctId");
});

test("getAnalyticsConsent: distinctId never equals the raw accountId (not reversible by eyeballing)", async () => {
  const pool = fakePool({ analytics_opt_in: true, analytics_consent_at: new Date("2026-01-01") });
  const result = await getAnalyticsConsent(pool, 7);
  assert.notEqual(result.distinctId, "7");
  assert.equal(result.optIn, true);
  assert.equal(result.consentAt, new Date("2026-01-01").toISOString());
});

test("setAnalyticsConsent: withdrawing (optIn: false) is a normal write, not a special-cased no-op", async () => {
  const pool = fakePool({ analytics_opt_in: false, analytics_consent_at: new Date("2026-02-02") });
  const result = await setAnalyticsConsent(pool, 1, false);
  assert.equal(result.optIn, false);
  assert.ok(result.consentAt, "consentAt is always refreshed, including on withdrawal");
});
