import { test } from "node:test";
import assert from "node:assert/strict";
import { hashStageInput } from "./results.js";

test("hashStageInput is stable regardless of key order", () => {
  const a = hashStageInput({ x: 1, y: { b: 2, a: 1 } });
  const b = hashStageInput({ y: { a: 1, b: 2 }, x: 1 });
  assert.equal(a, b);
});

test("hashStageInput differs when a value differs", () => {
  const a = hashStageInput({ x: 1 });
  const b = hashStageInput({ x: 2 });
  assert.notEqual(a, b);
});

test("hashStageInput preserves array order (order is meaningful)", () => {
  const a = hashStageInput({ list: [1, 2, 3] });
  const b = hashStageInput({ list: [3, 2, 1] });
  assert.notEqual(a, b);
});
