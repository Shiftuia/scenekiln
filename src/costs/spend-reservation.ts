import type pg from "pg";
import { config } from "../config.js";
import { usdToMicros, parseMicros } from "./money.js";

/**
 * Real spend (provider-billed micro-USD, generation_costs.provider_cost_micros —
 * never a guessed credit price) for one account over a rolling window.
 * NULL cost rows (provider didn't report a cost) are excluded, not treated
 * as 0 or as the cap-breaching worst case — an unknown is not a known-safe
 * free call, but guessing a number here would make the cap enforce against
 * data that isn't real, which is exactly what this module exists to avoid.
 */
export async function accountSpendMicros(pool: pg.Pool | pg.PoolClient, accountId: number, windowHours: number): Promise<number> {
  const result = await pool.query<{ total: string }>(
    `SELECT COALESCE(SUM(gc.provider_cost_micros), 0) AS total
     FROM generation_costs gc
     JOIN campaigns c ON c.id = gc.campaign_id
     WHERE c.owner_account_id = $1 AND gc.provider_cost_micros IS NOT NULL
       AND gc.created_at > now() - ($2 || ' hours')::interval`,
    [accountId, windowHours],
  );
  return parseMicros(result.rows[0]?.total ?? "0");
}

export async function globalSpendMicros(pool: pg.Pool | pg.PoolClient, windowHours: number): Promise<number> {
  const result = await pool.query<{ total: string }>(
    `SELECT COALESCE(SUM(provider_cost_micros), 0) AS total
     FROM generation_costs
     WHERE provider_cost_micros IS NOT NULL
       AND created_at > now() - ($1 || ' hours')::interval`,
    [windowHours],
  );
  return parseMicros(result.rows[0]?.total ?? "0");
}

/** Sum of this account's still-open (unexpired) cap reservations — the in-flight half of "committed + active" that spendGuard must count (MR-04). */
async function activeAccountReservationMicros(client: pg.PoolClient, accountId: number): Promise<number> {
  const result = await client.query<{ total: string }>(
    "SELECT COALESCE(SUM(amount_micros_usd), 0) AS total FROM spend_reservations WHERE account_id = $1 AND expires_at > now()",
    [accountId],
  );
  return parseMicros(result.rows[0]?.total ?? "0");
}

/** Same as activeAccountReservationMicros but across every account — the in-flight half of the global breaker's "committed + active". */
async function activeGlobalReservationMicros(client: pg.PoolClient): Promise<number> {
  const result = await client.query<{ total: string }>(
    "SELECT COALESCE(SUM(amount_micros_usd), 0) AS total FROM spend_reservations WHERE expires_at > now()",
  );
  return parseMicros(result.rows[0]?.total ?? "0");
}

export class GlobalCapExceededError extends Error {
  constructor() { super("global spend cap reached"); }
}
export class AccountCapExceededError extends Error {
  constructor() { super("account spend cap reached"); }
}

// Single advisory-lock namespace for every cap reservation attempt, any
// account. One lock (not per-account) deliberately: it fully serializes
// reserveCapSlot so two concurrent requests for the SAME account AND the
// global total are both read-after-write consistent — the race this module
// exists to close (REPRO 4: 5 parallel requests all read the same
// pre-write total and all passed before any had written its cost). A
// single short transaction (a couple of SELECTs + one INSERT) per request
// makes this cheap at this app's traffic scale; revisit with per-account
// locking only if contention is ever measured to matter.
const CAP_RESERVATION_LOCK_KEY = 0x5ca9d9a1;

/**
 * Atomically checks committed + in-flight spend against both the global
 * and per-account cap, and — if both pass — opens a reservation row that
 * counts toward "in-flight" for every reservation attempt made until it is
 * released (closeCapReservation) or its TTL expires. Mirrors the global-
 * before-account check order and error precedence of the pre-MR-04
 * spendGuard: `resolveAccountId` is not even called until the global cap
 * has already been confirmed clear, so a tripped global breaker never
 * needs a resolvable owner.
 *
 * Built as a plain function (not Express middleware) so MR-05's route/job
 * call sites can reuse it directly instead of only through spendGuard.
 */
export async function reserveCapSlot(
  pool: pg.Pool,
  resolveAccountId: () => number,
  amountMicrosUsd: number,
  externalRef: string,
  ttlSeconds: number,
): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)", [CAP_RESERVATION_LOCK_KEY]);

    const globalCapMicros = usdToMicros(config.spendCapGlobalUsd);
    const globalTotal = (await globalSpendMicros(client, config.spendCapGlobalWindowHours)) + (await activeGlobalReservationMicros(client));
    if (globalTotal + amountMicrosUsd > globalCapMicros) throw new GlobalCapExceededError();

    const accountId = resolveAccountId();

    const accountCapMicros = usdToMicros(config.spendCapAccountUsd);
    const accountTotal = (await accountSpendMicros(client, accountId, config.spendCapAccountWindowHours)) + (await activeAccountReservationMicros(client, accountId));
    if (accountTotal + amountMicrosUsd > accountCapMicros) throw new AccountCapExceededError();

    await client.query(
      `INSERT INTO spend_reservations (account_id, amount_micros_usd, external_ref, expires_at)
       VALUES ($1, $2, $3, now() + ($4 || ' seconds')::interval)`,
      [accountId, amountMicrosUsd, externalRef, ttlSeconds],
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

/** Closes a reservation on settle, failure, or a skipped call — idempotent (a missing/already-closed/already-expired row is a silent no-op, never an error). */
export async function releaseCapSlot(pool: pg.Pool, externalRef: string): Promise<void> {
  await pool.query("DELETE FROM spend_reservations WHERE external_ref = $1", [externalRef]);
}

/** Daily hygiene sweep (registered alongside sweepHangingReserves in retention-sweep-job.ts): expired reservations already stop counting toward any cap the moment expires_at passes, this just keeps the table from growing unbounded with rows nothing will ever release (crashed process, dropped connection). */
export async function sweepExpiredCapReservations(pool: pg.Pool): Promise<number> {
  const result = await pool.query("DELETE FROM spend_reservations WHERE expires_at < now()");
  return result.rowCount ?? 0;
}
