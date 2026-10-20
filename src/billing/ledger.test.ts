import assert from "node:assert/strict";
import test from "node:test";
import { BillingLedger, InsufficientBalanceError } from "./ledger.js";
import { testPool } from "../testing/test-db.js";

async function createAccount(): Promise<number> {
  const pool = await testPool();
  const result = await pool.query<{ id: string }>("INSERT INTO accounts (email) VALUES ($1) RETURNING id", [`billing-${crypto.randomUUID()}@example.test`]);
  return Number(result.rows[0].id);
}

test("promo grant increases one balance and generation debits promo before paid balance", async () => {
  const pool = await testPool();
  const ledger = new BillingLedger(pool);
  const accountId = await createAccount();
  const firstGrant = await ledger.grantPromo({ accountId, amountMicrosUsd: 100, reason: "early tester", issuedByAccountId: 1, idempotencyKey: crypto.randomUUID() });
  const secondGrant = await ledger.grantPromo({ accountId, amountMicrosUsd: 50, reason: "paid topup fixture", issuedByAccountId: 1, idempotencyKey: crypto.randomUUID() });

  const debit = await ledger.debit(accountId, 120, `generation:${crypto.randomUUID()}`);
  assert.equal(debit.reason, "generation_debit");
  assert.deepEqual(debit.meta.promoAllocations, [{ grantId: firstGrant.id, amountMicrosUsd: 100 }, { grantId: secondGrant.id, amountMicrosUsd: 20 }]);

  const entries = await ledger.entries(accountId);
  assert.equal(entries.reduce((total, entry) => total + entry.deltaMicrosUsd, 0), 30);
});

test("expired unused promo is visible as promo_expired and cannot fund a debit", async () => {
  const pool = await testPool();
  const ledger = new BillingLedger(pool);
  const accountId = await createAccount();
  await ledger.grantPromo({ accountId, amountMicrosUsd: 100, reason: "expired tester", issuedByAccountId: 1, idempotencyKey: crypto.randomUUID(), expiresAt: "2020-01-01T00:00:00.000Z" });

  const expired = await ledger.expirePromotions(accountId);
  assert.equal(expired.length, 1);
  assert.equal(expired[0].reason, "promo_expired");
  await assert.rejects(() => ledger.debit(accountId, 1, `generation:${crypto.randomUUID()}`), InsufficientBalanceError);
});

test("only a global platform administrator can issue promo", async () => {
  const pool = await testPool();
  const ledger = new BillingLedger(pool);
  const accountId = await createAccount();
  assert.equal(await ledger.isPlatformAdmin(accountId), false);
  assert.equal(await ledger.isPlatformAdmin(1), true);
});

test("promo grant retry with the same idempotency key returns the original entry and audit row", async () => {
  const pool = await testPool();
  const ledger = new BillingLedger(pool);
  const accountId = await createAccount();
  const input = { accountId, amountMicrosUsd: 250, reason: "retry-safe bonus", issuedByAccountId: 1, idempotencyKey: crypto.randomUUID() };

  const first = await ledger.grantPromo(input);
  const retried = await ledger.grantPromo(input);

  assert.equal(retried.id, first.id);
  const entries = await ledger.entries(accountId);
  assert.equal(entries.filter(entry => entry.reason === "promo_grant").length, 1);
  const auditRows = await pool.query("SELECT 1 FROM audit WHERE target_account_id = $1", [accountId]);
  assert.equal(auditRows.rowCount, 1);
});

test("promo grant writes exactly one audit row with actor, target, action, amount, reason, resulting balance", async () => {
  const pool = await testPool();
  const ledger = new BillingLedger(pool);
  const accountId = await createAccount();
  await ledger.grantPromo({ accountId, amountMicrosUsd: 250, reason: "beta tester bonus", issuedByAccountId: 1, idempotencyKey: crypto.randomUUID() });

  const auditRows = await pool.query<{
    actor_account_id: string;
    target_account_id: string;
    action: string;
    amount_micros_usd: string;
    reason: string;
    resulting_balance_micros_usd: string;
  }>("SELECT actor_account_id, target_account_id, action, amount_micros_usd, reason, resulting_balance_micros_usd FROM audit WHERE target_account_id = $1", [accountId]);

  assert.equal(auditRows.rowCount, 1);
  const row = auditRows.rows[0];
  assert.equal(Number(row.actor_account_id), 1);
  assert.equal(Number(row.target_account_id), accountId);
  assert.equal(row.action, "credit.promo_grant");
  assert.equal(Number(row.amount_micros_usd), 250);
  assert.equal(row.reason, "beta tester bonus");
  assert.equal(Number(row.resulting_balance_micros_usd), 250);
});

test("promo grant without a reason is rejected by the ledger itself and writes to neither table", async () => {
  const pool = await testPool();
  const ledger = new BillingLedger(pool);
  const accountId = await createAccount();

  await assert.rejects(() => ledger.grantPromo({ accountId, amountMicrosUsd: 100, reason: "   ", issuedByAccountId: 1, idempotencyKey: crypto.randomUUID() }), /reason is required/);

  const entries = await ledger.entries(accountId);
  assert.equal(entries.length, 0);
  const auditRows = await pool.query("SELECT 1 FROM audit WHERE target_account_id = $1", [accountId]);
  assert.equal(auditRows.rowCount, 0);
});

test("a failure after the ledger insert rolls back the whole transaction — no orphaned audit row, no orphaned ledger row", async () => {
  const pool = await testPool();
  class FailingLedger extends BillingLedger {
    protected override async insertAudit(): Promise<void> {
      throw new Error("forced failure after ledger insert");
    }
  }
  const ledger = new FailingLedger(pool);
  const accountId = await createAccount();

  await assert.rejects(
    () => ledger.grantPromo({ accountId, amountMicrosUsd: 100, reason: "forced rollback test", issuedByAccountId: 1, idempotencyKey: crypto.randomUUID() }),
    /forced failure after ledger insert/,
  );

  const entries = await ledger.entries(accountId);
  assert.equal(entries.length, 0);
  const auditRows = await pool.query("SELECT 1 FROM audit WHERE target_account_id = $1", [accountId]);
  assert.equal(auditRows.rowCount, 0);
});

/**
 * F4 (code review ADR §3.1): a reserve whose caller crashed
 * between reserve() and settle() must eventually be released back to the
 * balance by the retention sweep, but only once it's old enough that the
 * job that opened it has genuinely given up (not mid-retry).
 */
test("sweepHangingReserves releases a reserve old enough with no settle, but leaves a fresh unsettled reserve and an already-settled one alone", async () => {
  const pool = await testPool();
  const ledger = new BillingLedger(pool);
  const accountId = await createAccount();
  await ledger.grantPromo({ accountId, amountMicrosUsd: 1000, reason: "sweep test funding", issuedByAccountId: 1, idempotencyKey: crypto.randomUUID() });

  const oldHangingRef = `chunk-1:stt:${crypto.randomUUID()}`;
  await ledger.reserve(accountId, 100, oldHangingRef);
  await pool.query("UPDATE billing_transactions SET created_at = now() - interval '1 hour' WHERE external_ref = $1", [oldHangingRef]);

  const freshHangingRef = `chunk-2:stt:${crypto.randomUUID()}`;
  await ledger.reserve(accountId, 100, freshHangingRef);
  // No created_at backdate: this one is well within the sweep's age threshold.

  const settledRef = `chunk-3:stt:${crypto.randomUUID()}`;
  await ledger.reserve(accountId, 100, settledRef);
  await ledger.settle(accountId, settledRef, 40); // settles for less than reserved -> writes a generation_release settle row
  await pool.query("UPDATE billing_transactions SET created_at = now() - interval '1 hour' WHERE external_ref IN ($1, $2)", [settledRef, `${settledRef}:settle`]);

  const released = await ledger.sweepHangingReserves(30);
  assert.equal(released, 1, "only the old, unsettled reserve should be released");

  const entries = await ledger.entries(accountId);
  assert.ok(entries.some((e) => e.reason === "generation_release" && e.meta.sweptHanging === true), "the old hanging reserve must get a generation_release entry marked sweptHanging");
  assert.equal(entries.filter((e) => e.meta.sweptHanging === true).length, 1, "the fresh reserve and the already-settled reserve must not be touched");

  // Idempotent: running it again must not double-release the same reserve
  // (the first sweep's release() already wrote the `:settle` row, so the
  // second sweep's query no longer finds this reserve as hanging at all).
  const releasedAgain = await ledger.sweepHangingReserves(30);
  assert.equal(releasedAgain, 0, "a reserve already released by a prior sweep must not be found/released again");
  const entriesAfter = await ledger.entries(accountId);
  assert.equal(entriesAfter.filter((e) => e.meta.sweptHanging === true).length, 1, "the second sweep must not add a second release entry for the same reserve");
});

test("MR-01: sweepHangingReserves must not refund an exact-match settled reserve (diff === 0)", async () => {
  const pool = await testPool();
  const ledger = new BillingLedger(pool);
  const accountId = await createAccount();

  await ledger.grantPromo({
    accountId,
    amountMicrosUsd: 100_000,
    reason: "initial grant",
    issuedByAccountId: 1,
    idempotencyKey: crypto.randomUUID(),
  });

  const ref = `chunk-001:stt:${crypto.randomUUID()}`;
  await ledger.reserve(accountId, 50_000, ref);

  let entries = await ledger.entries(accountId);
  let balance = entries.reduce((sum, e) => sum + e.deltaMicrosUsd, 0);
  assert.equal(balance, 50_000, "balance after reserve should be 50,000");

  // Exact match settle (actualAmount === reserved, diff === 0)
  const settleResult = await ledger.settle(accountId, ref, 50_000);
  assert.ok(settleResult, "settle should return a settle entry");

  // Check DB: :settle row exists
  const settleRow = await pool.query("SELECT * FROM billing_transactions WHERE external_ref = $1", [`${ref}:settle`]);
  assert.equal(settleRow.rowCount, 1, "settle row must be recorded in DB");

  // Backdate reserve transaction to simulate 31 minutes passing
  await pool.query("UPDATE billing_transactions SET created_at = now() - interval '31 minutes' WHERE external_ref = $1", [ref]);

  // Sweep runs
  const sweptCount = await ledger.sweepHangingReserves(30);
  assert.equal(sweptCount, 0, "sweep must not refund settled reserve");

  entries = await ledger.entries(accountId);
  balance = entries.reduce((sum, e) => sum + e.deltaMicrosUsd, 0);
  assert.equal(balance, 50_000, "balance should remain 50,000 without bogus refund");
});

test("MR-02: Expiring promo must not double-debit account when generations were billed via reserve/settle", async () => {
  const pool = await testPool();
  const ledger = new BillingLedger(pool);
  const accountId = await createAccount();

  // 1. Grant $10 promo (10,000,000 micros) expiring tomorrow
  const expiry = new Date(Date.now() + 86400000);
  await ledger.grantPromo({
    accountId,
    amountMicrosUsd: 10_000_000,
    reason: "promo test",
    issuedByAccountId: 1,
    idempotencyKey: crypto.randomUUID(),
    expiresAt: expiry.toISOString(),
  });

  // 2. User spends $8 across sessions using the live pipeline (reserve + settle)
  const ref = `chunk-002:analyst:${crypto.randomUUID()}`;
  await ledger.reserve(accountId, 10_000_000, ref);
  await ledger.settle(accountId, ref, 8_000_000); // 8,000,000 spent, 2,000,000 released

  let entries = await ledger.entries(accountId);
  let balance = entries.reduce((sum, e) => sum + e.deltaMicrosUsd, 0);
  assert.equal(balance, 2_000_000, "remaining balance should be $2 (2,000,000 micros)");

  // 3. Time passes, promo expires
  const expiredEntries = await ledger.expirePromotions(accountId, new Date(Date.now() + 100000000));
  assert.equal(expiredEntries.length, 1);
  assert.equal(expiredEntries[0].deltaMicrosUsd, -2_000_000, "should only expire remaining 2,000,000 micros");

  entries = await ledger.entries(accountId);
  balance = entries.reduce((sum, e) => sum + e.deltaMicrosUsd, 0);
  assert.equal(balance, 0, "balance should be exactly 0, not negative");
});



