import { test } from "node:test";
import assert from "node:assert/strict";
import { charsPerSecond, estimateDurationMsFromChars, segmentCharBudget } from "./timing.js";

test("segmentCharBudget uses the measured Russian rate", () => {
  assert.equal(charsPerSecond("ru"), 14.9);
  assert.equal(segmentCharBudget(5, "ru"), Math.round(5 * 14.9));
});

test("segmentCharBudget falls back to the default rate for an unmeasured language", () => {
  assert.equal(segmentCharBudget(7, "en"), Math.round(7 * 15));
});

test("estimateDurationMsFromChars scales with the language's measured rate", () => {
  assert.equal(estimateDurationMsFromChars("a".repeat(149), "ru"), 10_000);
  assert.equal(estimateDurationMsFromChars("", "ru"), 0);
});
