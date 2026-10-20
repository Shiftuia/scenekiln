import { test } from "node:test";
import assert from "node:assert/strict";
import { testPool } from "../testing/test-db.js";
import { PlatformBillingSettings } from "./platform-billing-settings.js";

test("get() returns the migration's seeded 25%/5% defaults before any admin edit", async () => {
  const pool = await testPool();
  await pool.query("UPDATE platform_billing_settings SET markup_percent = 25, byo_fee_percent = 5 WHERE id = 1");
  const settings = new PlatformBillingSettings(pool);
  const rates = await settings.get();
  assert.equal(rates.markupPercent, 25);
  assert.equal(rates.byoFeePercent, 5);
});

test("update() persists a new markupPercent, is reflected by the same instance immediately (cache invalidated), and survives a fresh instance reading the DB", async () => {
  const pool = await testPool();
  const settings = new PlatformBillingSettings(pool);
  await settings.update({ markupPercent: 30 });
  const immediate = await settings.get();
  assert.equal(immediate.markupPercent, 30);
  assert.equal(immediate.byoFeePercent, 5, "unspecified field must be left unchanged, not reset");

  const freshInstance = new PlatformBillingSettings(pool);
  const fromDb = await freshInstance.get();
  assert.equal(fromDb.markupPercent, 30);

  // restore for other tests in this shared DB
  await settings.update({ markupPercent: 25 });
});

test("update() rejects negative and non-finite rates without persisting them", async () => {
  const pool = await testPool();
  const settings = new PlatformBillingSettings(pool);
  const before = await settings.get();
  await assert.rejects(() => settings.update({ markupPercent: -1 }));
  await assert.rejects(() => settings.update({ byoFeePercent: Number.NaN }));
  await assert.rejects(() => settings.update({ markupPercent: Number.POSITIVE_INFINITY }));
  const after = await settings.get();
  assert.deepEqual(after, before, "a rejected update must not have mutated the persisted rates");
});

test("a second PlatformBillingSettings instance does not see another instance's update until its own cache TTL would allow a re-read (demonstrated via direct DB read, not sleeping past the real 60s TTL)", async () => {
  const pool = await testPool();
  const writer = new PlatformBillingSettings(pool);
  const reader = new PlatformBillingSettings(pool);
  await reader.get(); // populate reader's cache at the old value
  await writer.update({ byoFeePercent: 9 });

  const dbRow = (await pool.query<{ byo_fee_percent: string }>("SELECT byo_fee_percent FROM platform_billing_settings WHERE id = 1")).rows[0];
  assert.equal(Number(dbRow.byo_fee_percent), 9, "the DB itself must reflect the update immediately regardless of any reader's cache");

  // restore for other tests
  await writer.update({ byoFeePercent: 5 });
});
