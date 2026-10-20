import { test } from "node:test";
import assert from "node:assert/strict";
import {
  computeGameEstimate,
  computeMonthEstimate,
  feePercentForMode,
  validateCalculatorInput,
  InvalidCalculatorInputError,
  type CalculatorInput,
  type CalculatorRates,
} from "./pricing-calculator.js";

const RATES: CalculatorRates = { markupPercent: 25, byoFeePercent: 5 };
const BASE: CalculatorInput = { gamesPerMonth: 4, hoursPerGame: 4, imagesPerHour: 4, recapEnabled: true };

test("feePercentForMode returns markupPercent for platform, byoFeePercent for byo, and 0 for self-host regardless of rates", () => {
  assert.equal(feePercentForMode("platform", RATES), 25);
  assert.equal(feePercentForMode("byo", RATES), 5);
  assert.equal(feePercentForMode("self-host", RATES), 0);
});

test("validateCalculatorInput rejects out-of-range, non-finite and fractional gamesPerMonth", () => {
  assert.throws(() => validateCalculatorInput({ ...BASE, gamesPerMonth: -1 }), InvalidCalculatorInputError);
  assert.throws(() => validateCalculatorInput({ ...BASE, gamesPerMonth: 61 }), InvalidCalculatorInputError);
  assert.throws(() => validateCalculatorInput({ ...BASE, gamesPerMonth: 4.5 }), InvalidCalculatorInputError);
  assert.throws(() => validateCalculatorInput({ ...BASE, hoursPerGame: Number.NaN }), InvalidCalculatorInputError);
  assert.throws(() => validateCalculatorInput({ ...BASE, hoursPerGame: 13 }), InvalidCalculatorInputError);
  assert.throws(() => validateCalculatorInput({ ...BASE, imagesPerHour: -0.1 }), InvalidCalculatorInputError);
  assert.doesNotThrow(() => validateCalculatorInput(BASE));
  // Boundaries are inclusive.
  assert.doesNotThrow(() => validateCalculatorInput({ ...BASE, gamesPerMonth: 0, hoursPerGame: 0, imagesPerHour: 0 }));
  assert.doesNotThrow(() => validateCalculatorInput({ ...BASE, gamesPerMonth: 60, hoursPerGame: 12, imagesPerHour: 20 }));
});

test("computeGameEstimate: zero-duration/zero-image game has zero provider cost and zero fee in every mode", () => {
  const zero: CalculatorInput = { gamesPerMonth: 1, hoursPerGame: 0, imagesPerHour: 0, recapEnabled: false };
  for (const mode of ["platform", "byo", "self-host"] as const) {
    const result = computeGameEstimate(zero, mode, RATES);
    assert.equal(result.providerCostMicros, 0);
    assert.equal(result.platformFeeMicros, 0);
    assert.equal(result.totalOutlayMicros, 0);
  }
});

test("computeGameEstimate: platform mode applies markupPercent on top of provider cost, byo applies byoFeePercent, self-host applies nothing", () => {
  const platform = computeGameEstimate(BASE, "platform", RATES);
  const byo = computeGameEstimate(BASE, "byo", RATES);
  const selfHost = computeGameEstimate(BASE, "self-host", RATES);

  assert.ok(platform.providerCostMicros > 0);
  assert.equal(platform.providerCostMicros, byo.providerCostMicros, "provider cost itself must not depend on mode — only the fee on top does");
  assert.equal(platform.providerCostMicros, selfHost.providerCostMicros);

  assert.equal(selfHost.platformFeeMicros, 0);
  assert.equal(selfHost.totalOutlayMicros, selfHost.providerCostMicros);

  assert.ok(platform.platformFeeMicros > byo.platformFeeMicros, "25% markup must charge more fee than 5% BYO fee for the same provider cost");
  assert.equal(platform.totalOutlayMicros, platform.providerCostMicros + platform.platformFeeMicros);
  assert.equal(byo.totalOutlayMicros, byo.providerCostMicros + byo.platformFeeMicros);
});

test("computeGameEstimate: recapEnabled adds a strictly positive recap line; disabling it removes that cost entirely, leaving the other three lines unchanged", () => {
  const withRecap = computeGameEstimate(BASE, "self-host", RATES);
  const withoutRecap = computeGameEstimate({ ...BASE, recapEnabled: false }, "self-host", RATES);

  const recapLineWith = withRecap.lines.find((l) => l.label === "Recap narration & voice")!;
  const recapLineWithout = withoutRecap.lines.find((l) => l.label === "Recap narration & voice")!;
  assert.ok(recapLineWith.providerCostMicros > 0);
  assert.equal(recapLineWithout.providerCostMicros, 0);

  for (const label of ["Transcription", "Scene analysis & graph", "Scene images"]) {
    const a = withRecap.lines.find((l) => l.label === label)!;
    const b = withoutRecap.lines.find((l) => l.label === label)!;
    assert.equal(a.providerCostMicros, b.providerCostMicros, `${label} must be unaffected by the recap toggle`);
  }
  assert.equal(withRecap.providerCostMicros - withoutRecap.providerCostMicros, recapLineWith.providerCostMicros);
});

test("computeGameEstimate: fractional hoursPerGame is handled (chunk count rounds up, not down) and never produces a negative or NaN cost", () => {
  const fractional = computeGameEstimate({ ...BASE, hoursPerGame: 3.5 }, "self-host", RATES);
  assert.ok(Number.isFinite(fractional.providerCostMicros));
  assert.ok(fractional.providerCostMicros > 0);
  assert.ok(Number.isInteger(fractional.providerCostMicros), "monetary amounts must be integer micros, never fractional");
});

test("computeGameEstimate: every per-line and total amount is a non-negative integer (deterministic ceil-based rounding, never float residue)", () => {
  for (const mode of ["platform", "byo", "self-host"] as const) {
    const result = computeGameEstimate(BASE, mode, RATES);
    for (const line of result.lines) {
      assert.ok(Number.isInteger(line.providerCostMicros) && line.providerCostMicros >= 0);
    }
    assert.ok(Number.isInteger(result.providerCostMicros) && result.providerCostMicros >= 0);
    assert.ok(Number.isInteger(result.platformFeeMicros) && result.platformFeeMicros >= 0);
    assert.ok(Number.isInteger(result.totalOutlayMicros) && result.totalOutlayMicros >= 0);
  }
});

test("computeGameEstimate: a markupPercent change (admin edit) changes platform-mode output but leaves self-host output untouched", () => {
  const before = computeGameEstimate(BASE, "platform", { markupPercent: 25, byoFeePercent: 5 });
  const after = computeGameEstimate(BASE, "platform", { markupPercent: 40, byoFeePercent: 5 });
  assert.notEqual(before.platformFeeMicros, after.platformFeeMicros);
  assert.ok(after.platformFeeMicros > before.platformFeeMicros);

  const selfHostBefore = computeGameEstimate(BASE, "self-host", { markupPercent: 25, byoFeePercent: 5 });
  const selfHostAfter = computeGameEstimate(BASE, "self-host", { markupPercent: 40, byoFeePercent: 5 });
  assert.equal(selfHostBefore.totalOutlayMicros, selfHostAfter.totalOutlayMicros, "self-host is never affected by markupPercent");
});

test("computeMonthEstimate scales every per-game figure linearly by gamesPerMonth, and zero games per month is all-zero", () => {
  const perGame = computeGameEstimate(BASE, "platform", RATES);
  const perMonth = computeMonthEstimate(BASE, "platform", RATES);
  assert.equal(perMonth.providerCostMicros, perGame.providerCostMicros * BASE.gamesPerMonth);
  assert.equal(perMonth.platformFeeMicros, perGame.platformFeeMicros * BASE.gamesPerMonth);
  assert.equal(perMonth.totalOutlayMicros, perGame.totalOutlayMicros * BASE.gamesPerMonth);
  for (let i = 0; i < perMonth.lines.length; i++) {
    assert.equal(perMonth.lines[i].providerCostMicros, perGame.lines[i].providerCostMicros * BASE.gamesPerMonth);
  }

  const zeroGames = computeMonthEstimate({ ...BASE, gamesPerMonth: 0 }, "platform", RATES);
  assert.equal(zeroGames.totalOutlayMicros, 0);
  assert.equal(zeroGames.providerCostMicros, 0);
});

test("computeMonthEstimate rejects invalid input the same way computeGameEstimate does (shared validateCalculatorInput call)", () => {
  assert.throws(() => computeMonthEstimate({ ...BASE, gamesPerMonth: -5 }, "platform", RATES), InvalidCalculatorInputError);
  assert.throws(() => computeMonthEstimate({ ...BASE, hoursPerGame: Number.POSITIVE_INFINITY }, "platform", RATES), InvalidCalculatorInputError);
});
