import assert from "node:assert/strict";
import test from "node:test";
import { composeImagePrompt } from "./compose-prompt.js";
import { buildReferenceSet } from "./reference-set.js";
import type { CharacterAction } from "../types.js";

const group = { path: "/group.jpg", mimeType: "image/jpeg" } as const;
const roster = [
  { name: "Mira", anchor: "the dwarf", photoLocation: "in the centre of the photo", referenceCrop: { path: "/mira.jpg", mimeType: "image/jpeg" } },
  { name: "Tobin", anchor: "the archer", photoLocation: "on the right of the photo", referenceCrop: { path: "/tobin.jpg", mimeType: "image/jpeg" } },
  { name: "Sela", anchor: "the mage", photoLocation: "on the left of the photo", referenceCrop: { path: "/sela.jpg", mimeType: "image/jpeg" } },
];
const actions: CharacterAction[] = [
  { name: "Mira", position: "left" },
  { name: "Tobin", position: "right" },
  { name: "Sela", position: "background" },
];

test("only the at-most-2 focal characters (position left/right/center) get a personal reference image; background is excluded even with a crop on file", () => {
  const refs = buildReferenceSet({ mode: "crops+group", roster, present: roster, characterActions: actions, groupPhoto: group });
  assert.deepEqual(refs.images.map((r) => r.path), ["/mira.jpg", "/tobin.jpg"]);
  assert.deepEqual(refs.slots, [{ kind: "character", name: "Mira" }, { kind: "character", name: "Tobin" }]);
});

test("a focal character currently in a non-humanoid form gets no reference image (their crop shows the usual body)", () => {
  const shapeshifted: CharacterAction[] = [{ name: "Mira", position: "left", form: "a large tiger" }, { name: "Tobin", position: "right" }];
  const refs = buildReferenceSet({ mode: "crops+group", roster, present: roster, characterActions: shapeshifted, groupPhoto: group });
  assert.deepEqual(refs.slots, [{ kind: "character", name: "Tobin" }]);
});

test("crop reference instruction binds each focal character to its image index by anchor, never by roster name", () => {
  const refs = buildReferenceSet({ mode: "crops+group", roster, present: roster, characterActions: actions, groupPhoto: group });
  const prompt = composeImagePrompt({ scene: "Forest path", roster, presentNames: roster.map((c) => c.name), characterActions: actions, references: refs.slots });
  assert.match(prompt, /On the left, the dwarf \(image 1\)/);
  assert.match(prompt, /On the right, the archer \(image 2\)/);
  assert.doesNotMatch(prompt, /\bMira\b|\bTobin\b|\bSela\b/);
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
    { name: "Mira", position: "left" },
    { name: "Tobin", position: "right" },
    { name: "Sela", position: "center" },
  ];
  const refs = buildReferenceSet({
    mode: "crops+group",
    roster,
    present: roster,
    characterActions: allFocal,
    groupPhoto: group,
    maxReferences: 2,
    priorityOrder: ["Sela", "Mira"],
  });
  assert.deepEqual(refs.slots, [{ kind: "character", name: "Sela" }, { kind: "character", name: "Mira" }]);
});

test("maxReferences falls back to roster order for names absent from priorityOrder", () => {
  const allFocal: CharacterAction[] = [
    { name: "Mira", position: "left" },
    { name: "Tobin", position: "right" },
    { name: "Sela", position: "center" },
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
  assert.deepEqual(refs.slots, [{ kind: "character", name: "Mira" }, { kind: "character", name: "Tobin" }]);
});
