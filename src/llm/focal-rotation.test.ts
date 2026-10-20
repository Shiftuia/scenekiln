import { test } from "node:test";
import assert from "node:assert/strict";
import { applyFocalRotation, computeFocalPriority } from "./focal-rotation.js";
import type { VisualDirection } from "../types.js";

test("computeFocalPriority puts the action's subject first, then anyone background 2+ frames running, then roster order", () => {
  const present = [{ name: "A" }, { name: "B", current_action: "dodges the dart" }, { name: "C" }];
  assert.deepEqual(computeFocalPriority(present, {}), ["B", "A", "C"]);
  assert.deepEqual(computeFocalPriority(present, { C: 2 }), ["B", "C", "A"]);
});

function chars(positions: Record<string, VisualDirection["characters"][number]["position"]>): VisualDirection["characters"] {
  return Object.entries(positions).map(([name, position]) => ({ name, action: "", ...(position ? { position } : {}) }));
}

test("applyFocalRotation swaps the subject into frame, reusing the swapped-out slot, when the cap already has 2 focal characters", () => {
  const result = applyFocalRotation(chars({ A: "left", B: "right", C: "background" }), ["C", "A", "B"], 2);
  assert.deepEqual(result.find((c) => c.name === "C")?.position, "right");
  assert.deepEqual(result.find((c) => c.name === "B")?.position, "background");
  assert.equal(result.find((c) => c.name === "A")?.position, "left");
});

test("applyFocalRotation fills a free slot directly when the cap has room, no swap needed", () => {
  const result = applyFocalRotation(chars({ A: "left", B: "background", C: "background" }), ["C", "A", "B"], 2);
  assert.equal(result.find((c) => c.name === "A")?.position, "left");
  assert.notEqual(result.find((c) => c.name === "C")?.position, "background");
  assert.equal(result.find((c) => c.name === "B")?.position, "background");
});

test("applyFocalRotation is a no-op when every priority name within the cap already has a face", () => {
  const input = chars({ A: "left", B: "right", C: "background" });
  const result = applyFocalRotation(input, ["A", "B", "C"], 2);
  assert.deepEqual(result, input);
});

test("rotation over 6 frames with a static roster and no action subject gives each of 3 characters a face at least twice", () => {
  const roster = ["A", "B", "C"];
  const faceCounts: Record<string, number> = { A: 0, B: 0, C: 0 };
  const streaks: Record<string, number> = { A: 0, B: 0, C: 0 };
  const max = 2;

  for (let frame = 0; frame < 6; frame++) {
    // Simulate the prompt-writer always handing the first 2 roster members
    // the focal slots (the exact bug this feature fixes) — rotation must
    // override that every time someone's streak reaches the threshold.
    const written: VisualDirection["characters"] = [
      { name: "A", action: "", position: "left" },
      { name: "B", action: "", position: "right" },
      { name: "C", action: "", position: "background" },
    ];
    const present = roster.map((name) => ({ name }));
    const priority = computeFocalPriority(present, streaks);
    const result = applyFocalRotation(written, priority, max);

    for (const name of roster) {
      const focal = result.find((c) => c.name === name)?.position !== "background";
      if (focal) {
        faceCounts[name]++;
        streaks[name] = 0;
      } else {
        streaks[name]++;
      }
    }
  }

  for (const name of roster) {
    assert.ok(faceCounts[name] >= 2, `${name} got a face in ${faceCounts[name]} of 6 frames, expected at least 2`);
  }
});
