import assert from "node:assert/strict";
import { test } from "node:test";
import { isCharacterDirty, updateDirtyIds } from "./character-dirty.js";

test("isCharacterDirty flags unsaved changes across name, player, description, and anchor", () => {
  const initial = {
    name: "Thorin",
    playerName: "Alice",
    description: "A dwarven warrior with an axe",
    anchor: "Axe at his belt",
  };

  assert.equal(isCharacterDirty(initial, initial), false, "unmodified character is not dirty");

  assert.equal(isCharacterDirty({ ...initial, name: "Thorin Oakenshield" }, initial), true);
  assert.equal(isCharacterDirty({ ...initial, playerName: "Bob" }, initial), true);
  assert.equal(isCharacterDirty({ ...initial, description: "A dwarven king" }, initial), true);
  assert.equal(isCharacterDirty({ ...initial, anchor: "Crown of gold" }, initial), true);

  // Null vs empty string normalization
  const emptyBase = { name: "Thorin", playerName: null, description: null, anchor: null };
  assert.equal(
    isCharacterDirty({ name: "Thorin", playerName: "", description: "", anchor: "" }, emptyBase),
    false,
    "empty string and null/omitted fields are treated identically",
  );
});

test("updateDirtyIds preserves Set identity when status has not changed, preventing 60,000 renders/s loop", () => {
  const initialSet = new Set(["char-1"]);

  // 1. Redundant add of already-dirty character returns identical reference
  const sameAdd = updateDirtyIds(initialSet, "char-1", true);
  assert.equal(sameAdd, initialSet, "must return exact same Set instance when id is already marked dirty");

  // 2. Redundant clear of clean character returns identical reference
  const sameClear = updateDirtyIds(initialSet, "char-2", false);
  assert.equal(sameClear, initialSet, "must return exact same Set instance when id is already clean");

  // 3. New dirty ID allocates new Set containing both
  const added = updateDirtyIds(initialSet, "char-2", true);
  assert.notEqual(added, initialSet);
  assert.deepEqual(Array.from(added).sort(), ["char-1", "char-2"]);

  // 4. Clearing existing dirty ID allocates new Set without it
  const cleared = updateDirtyIds(added, "char-1", false);
  assert.notEqual(cleared, added);
  assert.deepEqual(Array.from(cleared), ["char-2"]);

  // 5. Simulate repeated notification loop (e.g. 5,000 rapid cycles)
  let currentSet = initialSet;
  for (let i = 0; i < 5_000; i++) {
    currentSet = updateDirtyIds(currentSet, "char-1", true);
  }
  assert.equal(currentSet, initialSet, "5,000 redundant dirty notifications result in zero allocations and no state shifts");
});
