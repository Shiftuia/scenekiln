import { test } from "node:test";
import assert from "node:assert/strict";
import { usdToMicros, microsToUsdString, parseMicros, reportedUsdCost } from "./money.js";

test("USD decimals and scientific notation round half-up to integer micros", () => {
  assert.equal(usdToMicros(0.1 + 0.2), 300_000);
  assert.equal(usdToMicros(1.23e-5), 12);
  assert.equal(usdToMicros("0.000123"), 123);
  assert.equal(usdToMicros("5e-7"), 1);
  assert.equal(usdToMicros("4.999e-7"), 0);
  assert.equal(usdToMicros("1.2345675"), 1_234_568);
  assert.equal(reportedUsdCost(0.0000123), 0.000012);
  assert.equal(reportedUsdCost(undefined), null);
  assert.equal(reportedUsdCost(0), 0);
  assert.throws(() => reportedUsdCost(-1));
  assert.equal(usdToMicros(0), 0);
  for (const bad of [NaN, Infinity, -0.1, "-0.00001", "abc", ""]) assert.throws(() => usdToMicros(bad));
  assert.throws(() => usdToMicros("9007199255"), /safe/);
});

test("ten thousand tiny calls sum without floating-point drift", () => {
  const total = Array.from({ length: 10_000 }, () => usdToMicros("0.0000123")).reduce((sum, cost) => sum + cost, 0);
  assert.equal(total, 120_000);
  assert.equal(microsToUsdString(total), "0.12");
  assert.equal(microsToUsdString(1), "0.000001");
  assert.equal(parseMicros("20000000"), 20_000_000);
  assert.throws(() => parseMicros("9007199254740992"), /safe/);
});
