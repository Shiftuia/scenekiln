import { test } from "node:test";
import assert from "node:assert/strict";
import { shouldAutoPause, AUTO_PAUSE_SILENT_STREAK, AUTO_PAUSE_OFF_TOPIC_STREAK, type ChunkOutcome } from "./lifecycle-config.js";

function chunk(o: ChunkOutcome = {}): ChunkOutcome {
  return o;
}

test("shouldAutoPause: below either threshold does not pause", () => {
  const history: ChunkOutcome[] = [chunk(), chunk({ skipReason: "skipped: silent/too short" })];
  assert.deepEqual(shouldAutoPause(history), { pause: false });
});

test(`shouldAutoPause: ${AUTO_PAUSE_SILENT_STREAK} consecutive silent/skipped chunks trigger a pause`, () => {
  const history: ChunkOutcome[] = [
    chunk(),
    chunk({ skipReason: "skipped: silent/too short" }),
    chunk({ skipReason: "skipped: silent/too short" }),
  ];
  assert.deepEqual(shouldAutoPause(history), { pause: true, reason: "silent_streak" });
});

test(`shouldAutoPause: ${AUTO_PAUSE_OFF_TOPIC_STREAK} consecutive off-topic chunks trigger a pause`, () => {
  const history: ChunkOutcome[] = [
    chunk({ offTopic: true }),
    chunk({ offTopic: true }),
    chunk({ offTopic: true }),
  ];
  assert.deepEqual(shouldAutoPause(history), { pause: true, reason: "off_topic_streak" });
});

test("shouldAutoPause: only the trailing streak counts — a normal chunk resets it", () => {
  const history: ChunkOutcome[] = [
    chunk({ offTopic: true }),
    chunk({ offTopic: true }),
    chunk(), // normal chunk breaks the streak
    chunk({ offTopic: true }),
  ];
  assert.deepEqual(shouldAutoPause(history), { pause: false });
});

test("shouldAutoPause: 2 off-topic chunks alone (below the 3-streak) does not pause, even though it would for the silent rule", () => {
  const history: ChunkOutcome[] = [chunk({ offTopic: true }), chunk({ offTopic: true })];
  assert.deepEqual(shouldAutoPause(history), { pause: false });
});

test("shouldAutoPause: silent streak takes priority when both thresholds happen to be met simultaneously", () => {
  // A chunk that is both silent-skipped and off-topic-marked never happens in
  // practice (skip_reason chunks never reach the analyst), but the function
  // should still resolve deterministically to the silent_streak reason.
  const history: ChunkOutcome[] = [
    chunk({ skipReason: "skipped: silent/too short", offTopic: true }),
    chunk({ skipReason: "skipped: silent/too short", offTopic: true }),
  ];
  assert.deepEqual(shouldAutoPause(history), { pause: true, reason: "silent_streak" });
});

test("shouldAutoPause: empty history never pauses", () => {
  assert.deepEqual(shouldAutoPause([]), { pause: false });
});
