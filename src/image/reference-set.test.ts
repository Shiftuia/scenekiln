import assert from "node:assert/strict";
import test from "node:test";
import { composeImagePrompt } from "./compose-prompt.js";
import { buildReferenceSet } from "./reference-set.js";
import type { CharacterAction } from "../types.js";

const group = { path: "/group.jpg", mimeType: "image/jpeg" } as const;
const roster = [
  { name: "Borin", anchor: "the dwarf", photoLocation: "in the centre of the photo", referenceCrop: { path: "/borin.jpg", mimeType: "image/jpeg" } },
  { name: "Kaira", anchor: "the archer", photoLocation: "on the right of the photo", referenceCrop: { path: "/kaira.jpg", mimeType: "image/jpeg" } },
  { name: "Lyra", anchor: "the mage", photoLocation: "on the left of the photo", referenceCrop: { path: "/lyra.jpg", mimeType: "image/jpeg" } },
];
const actions: CharacterAction[] = [
  { name: "Borin", position: "left" },
  { name: "Kaira", position: "right" },
  { name: "Lyra", position: "background" },
];

test("only the at-most-2 focal characters (position left/right/center) get a personal reference image; background is excluded even with a crop on file", () => {
  const refs = buildReferenceSet({ mode: "crops+group", roster, present: roster, characterActions: actions, groupPhoto: group });
  assert.deepEqual(refs.images.map((r) => r.path), ["/borin.jpg", "/kaira.jpg"]);
  assert.deepEqual(refs.slots, [{ kind: "character", name: "Borin" }, { kind: "character", name: "Kaira" }]);
});

test("a focal character currently in a non-humanoid form gets no reference image (their crop shows the usual body)", () => {
  const shapeshifted: CharacterAction[] = [{ name: "Borin", position: "left", form: "a large tiger" }, { name: "Kaira", position: "right" }];
  const refs = buildReferenceSet({ mode: "crops+group", roster, present: roster, characterActions: shapeshifted, groupPhoto: group });
  assert.deepEqual(refs.slots, [{ kind: "character", name: "Kaira" }]);
});

test("crop reference instruction binds each focal character to its image index by anchor, never by roster name", () => {
  const refs = buildReferenceSet({ mode: "crops+group", roster, present: roster, characterActions: actions, groupPhoto: group });
  const prompt = composeImagePrompt({ scene: "Forest path", roster, presentNames: roster.map((c) => c.name), characterActions: actions, references: refs.slots });
  assert.match(prompt, /On the left, the dwarf \(image 1\)/);
  assert.match(prompt, /On the right, the archer \(image 2\)/);
  assert.doesNotMatch(prompt, /\bTur\b|\bKaira\b|\bLyra\b/);
});

test("without any characterActions, nobody is focal and buildReferenceSet attaches nothing even with crops on file", () => {
  const refs = buildReferenceSet({ mode: "crops+group", roster, present: roster, groupPhoto: group });
  assert.deepEqual(refs, { images: [], slots: [] });
});

test("without personal character images, no focal character has a crop even though positions are set", () => {
  const refs = buildReferenceSet({
    mode: "crops+group",
    roster: roster.map(({ referenceCrop: _crop, ...c }) => c),
    present: roster,
    characterActions: actions,
    groupPhoto: group,
  });
  assert.deepEqual(refs, { images: [], slots: [] });
});

test("maxReferences trims excess eligible characters by priorityOrder, not roster order (flag off + big party)", () => {
  const allFocal: CharacterAction[] = [
    { name: "Borin", position: "left" },
    { name: "Kaira", position: "right" },
    { name: "Lyra", position: "center" },
  ];
  const refs = buildReferenceSet({
    mode: "crops+group",
    roster,
    present: roster,
    characterActions: allFocal,
    groupPhoto: group,
    maxReferences: 2,
    priorityOrder: ["Lyra", "Borin"],
  });
  assert.deepEqual(refs.slots, [{ kind: "character", name: "Lyra" }, { kind: "character", name: "Borin" }]);
});

test("maxReferences falls back to roster order for names absent from priorityOrder", () => {
  const allFocal: CharacterAction[] = [
    { name: "Borin", position: "left" },
    { name: "Kaira", position: "right" },
    { name: "Lyra", position: "center" },
  ];
  const refs = buildReferenceSet({
    mode: "crops+group",
    roster,
    present: roster,
    characterActions: allFocal,
    groupPhoto: group,
    maxReferences: 2,
    priorityOrder: [],
  });
  assert.deepEqual(refs.slots, [{ kind: "character", name: "Borin" }, { kind: "character", name: "Kaira" }]);
});
