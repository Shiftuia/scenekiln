import { test } from "node:test";
import assert from "node:assert/strict";
import { seededUnitRandom, computeKenBurnsKeyframes, coverMarginPct } from "./kenBurns.js";

test("seededUnitRandom is deterministic per seed and lands in [0, 1)", () => {
  for (const seed of ["img-1", "https://x/scene-7.png", ""]) {
    const a = seededUnitRandom(seed);
    const b = seededUnitRandom(seed);
    assert.equal(a, b);
    assert.ok(a >= 0 && a < 1, `${seed} -> ${a}`);
  }
});

test("seededUnitRandom diverges across different seeds", () => {
  const values = new Set(["a", "b", "c", "d", "e"].map(seededUnitRandom));
  assert.ok(values.size > 1, "expected different seeds to produce different values");
});

test("computeKenBurnsKeyframes is deterministic and picks scales from the given range", () => {
  const seed = "campaign-1/session-2/chunk-3";
  const a = computeKenBurnsKeyframes(seed, [1.0, 1.08], 3);
  const b = computeKenBurnsKeyframes(seed, [1.0, 1.08], 3);
  assert.deepEqual(a, b);
  assert.ok([1.0, 1.08].includes(a.fromScale));
  assert.ok([1.0, 1.08].includes(a.toScale));
  assert.notEqual(a.fromScale, a.toScale);
});

test("different image seeds don't all move identically", () => {
  const tracks = ["img-a", "img-b", "img-c", "img-d", "img-e"].map((s) => computeKenBurnsKeyframes(s));
  const distinctAngles = new Set(tracks.map((t) => `${t.toX.toFixed(3)},${t.toY.toFixed(3)},${t.fromScale}`));
  assert.ok(distinctAngles.size > 1, "expected pan direction/zoom-in-vs-out to vary across images");
});

test("pan is zero at the un-zoomed end and bounded by panRangePct at the zoomed end", () => {
  for (const seed of ["a", "b", "c", "d", "e", "f", "g"]) {
    const panRangePct = 3;
    const kf = computeKenBurnsKeyframes(seed, [1.0, 1.08], panRangePct);
    const zeroEnd = kf.fromScale === 1.0 ? { x: kf.fromX, y: kf.fromY } : { x: kf.toX, y: kf.toY };
    const zoomedEnd = kf.fromScale === 1.08 ? { x: kf.fromX, y: kf.fromY } : { x: kf.toX, y: kf.toY };
    assert.equal(zeroEnd.x, 0);
    assert.equal(zeroEnd.y, 0);
    const mag = Math.hypot(zoomedEnd.x, zoomedEnd.y);
    assert.ok(mag <= panRangePct + 1e-9, `pan magnitude ${mag} exceeds panRangePct ${panRangePct}`);
  }
});

// Safety invariant behind the "no visible empty edges at any point" requirement: since a
// two-keyframe WAAPI animation interpolates scale and translate along the same progress
// curve, the pan actually needed at any intermediate frame must never exceed the margin
// that frame's zoom level created.
test("required pan never exceeds the margin available at any interpolated animation frame", () => {
  const zoomRange: [number, number] = [1.0, 1.08];
  const panRangePct = 3;
  for (const seed of ["a", "b", "c", "d", "e", "f", "g", "h", "img-1", "img-2"]) {
    const kf = computeKenBurnsKeyframes(seed, zoomRange, panRangePct);
    for (let t = 0; t <= 1; t += 0.05) {
      const scale = kf.fromScale + t * (kf.toScale - kf.fromScale);
      const x = kf.fromX + t * (kf.toX - kf.fromX);
      const y = kf.fromY + t * (kf.toY - kf.fromY);
      const required = Math.hypot(x, y);
      const available = coverMarginPct(scale);
      assert.ok(required <= available + 1e-9, `seed=${seed} t=${t}: required ${required} > available ${available}`);
    }
  }
});

test("coverMarginPct is 0 at scale 1 and grows with scale", () => {
  assert.equal(coverMarginPct(1), 0);
  assert.ok(coverMarginPct(1.08) > coverMarginPct(1.04));
});
