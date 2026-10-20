import { test } from "node:test";
import assert from "node:assert/strict";
import { composeImagePrompt, focalCharacters, namesMatch, resolvePresent, type ComposeCharacter } from "./compose-prompt.js";
import type { CharacterAction } from "../types.js";

const ROSTER: ComposeCharacter[] = [
  { name: "Борин Медный", visual: "Dwarf man, stocky, waist-length braided auburn beard, fur mantle, greatsword on his back", anchor: "the stocky dwarf man", photoLocation: "in the centre of the photo" },
  { name: "Искра Светлая", visual: "Half-elf woman, tall, dark hair in a low bun, black leather armour, longbow and quiver", anchor: "the tall half-elf woman", photoLocation: "on the right of the photo" },
  { name: "Лира Звёздная", visual: "Elf woman, dark green hooded cloak, gnarled wooden staff", anchor: "the elf woman in a hooded cloak" },
  { name: "Ведущий", visual: "Not depicted; no fixed appearance." },
];

const ACTIONS: CharacterAction[] = [
  { name: "Борин Медный", action: "wades knee-deep, sword raised over his head", position: "left" },
  { name: "Искра Светлая", action: "scans the far bank", position: "right" },
  { name: "Лира Звёздная", action: "prowls ahead through the shallows", form: "a large tiger", position: "background" },
];

test("world anchor and scene open the prompt, style is appended last, no roster name ever appears", () => {
  const prompt = composeImagePrompt({
    styleOpener: "A live-action film still.",
    styleBlock: "Style paragraph.",
    scene: "Wide shot of the party crossing a misty ford at dawn, low camera.",
    roster: ROSTER,
    presentNames: ROSTER.map((c) => c.name),
    characterActions: ACTIONS,
  });
  assert.match(prompt, /^A live-action film still\./);
  assert.match(prompt, /A pre-industrial medieval dark-fantasy world/);
  assert.match(prompt, /Scene: Wide shot of the party crossing a misty ford at dawn, low camera\./);
  assert.ok(prompt.endsWith("Style paragraph."));
  assert.ok(prompt.indexOf("Scene:") < prompt.indexOf("Style paragraph."));
  for (const c of ROSTER) assert.doesNotMatch(prompt, new RegExp(c.name));
});

test("flag off (default): focal characters get an individual sentence per the writer's own positions, background line doesn't forbid NPC faces", () => {
  const prompt = composeImagePrompt({
    scene: "S.",
    roster: ROSTER,
    presentNames: ROSTER.map((c) => c.name),
    characterActions: ACTIONS,
  });
  assert.match(prompt, /On the left: Dwarf man, stocky, waist-length braided auburn beard, fur mantle, greatsword on his back\. Wades knee-deep, sword raised over his head\./);
  assert.match(prompt, /On the right: Half-elf woman, tall, dark hair in a low bun, black leather armour, longbow and quiver\. Scans the far bank\./);
  assert.match(prompt, /Other present party members stay in the background, seen from behind or in shadow\./);
  assert.doesNotMatch(prompt, /no other faces are shown/);
  assert.doesNotMatch(prompt, /tiger/i, "the background-positioned tiger form must not be described individually");
});

test("flag on: at most focalCapMax focal characters get an individual sentence; the rest are one collective background line forbidding other faces", () => {
  const prompt = composeImagePrompt({
    scene: "S.",
    roster: ROSTER,
    presentNames: ROSTER.map((c) => c.name),
    characterActions: ACTIONS,
    focalCapEnabled: true,
    focalCapMax: 2,
  });
  assert.match(prompt, /On the left: Dwarf man, stocky, waist-length braided auburn beard, fur mantle, greatsword on his back\. Wades knee-deep, sword raised over his head\./);
  assert.match(prompt, /On the right: Half-elf woman, tall, dark hair in a low bun, black leather armour, longbow and quiver\. Scans the far bank\./);
  assert.match(prompt, /Other present party members stay in the background, seen from behind or in shadow; no other faces are shown\./);
  assert.doesNotMatch(prompt, /tiger/i, "the background-positioned tiger form must not be described individually");
});

test("focal character bound to a personal reference image: anchor + \"image N\", no visual card text, identity-lock sentence", () => {
  const prompt = composeImagePrompt({
    scene: "S.",
    roster: ROSTER,
    presentNames: ["Борин Медный", "Искра Светлая"],
    characterActions: ACTIONS,
    references: [{ kind: "character", name: "Борин Медный" }, { kind: "character", name: "Искра Светлая" }],
  });
  assert.match(prompt, /On the left, the stocky dwarf man \(image 1\)/);
  assert.match(prompt, /Keep face, build and costume exactly as in image 1\./);
  assert.match(prompt, /On the right, the tall half-elf woman \(image 2\)/);
  assert.match(prompt, /Keep face, build and costume exactly as in image 2\./);
  assert.doesNotMatch(prompt, /waist-length braided auburn beard/, "the full visual card must not repeat once a personal reference image is attached");
});

test("focal character with no personal reference falls back to the written visual card, no image-N binding", () => {
  const prompt = composeImagePrompt({
    scene: "S.",
    roster: ROSTER,
    presentNames: ["Лира Звёздная"],
    characterActions: [{ name: "Лира Звёздная", action: "prowls ahead", position: "center" }],
  });
  assert.match(prompt, /On the center: Elf woman, dark green hooded cloak, gnarled wooden staff\. Prowls ahead\./);
  assert.doesNotMatch(prompt, /image \d/);
});

test("non-humanoid form is stated for a focal character but never suppresses the position slot", () => {
  const prompt = composeImagePrompt({
    scene: "S.",
    roster: [{ name: "Лира", visual: "Elf woman." }],
    presentNames: ["Лира"],
    characterActions: [{ name: "Лира", action: "leaps", form: "a large tiger", position: "left" }],
  });
  assert.match(prompt, /On the left: Elf woman\. Currently in the form of a large tiger \(not their usual body\)\. Leaps\./);
});

test("group photo reference: location-hint disclaimer appears only when a focal character actually has a photoLocation", () => {
  const withHint = composeImagePrompt({
    scene: "S.",
    roster: ROSTER,
    presentNames: ["Борин Медный"],
    characterActions: [{ name: "Борин Медный", action: "waits", position: "center" }],
    references: [{ kind: "group" }],
  });
  assert.match(withHint, /These locations describe the reference photo only/);

  const withoutHint = composeImagePrompt({
    scene: "S.",
    roster: [{ name: "Solo", visual: "Human man" }],
    presentNames: ["Solo"],
    characterActions: [{ name: "Solo", action: "waits", position: "center" }],
    references: [{ kind: "group" }],
  });
  assert.doesNotMatch(withoutHint, /These locations describe/);
});

test("empty roster and empty scene retain the mandatory world anchor and optional opener/style", () => {
  const prompt = composeImagePrompt({ styleOpener: "Opener.", styleBlock: "Style.", scene: "  ", roster: [] });
  assert.equal(
    prompt,
    "Opener.\n\nA pre-industrial medieval dark-fantasy world: torchlight, lanterns and candles; wood, stone, iron and leather.\n\nStyle.",
  );
});

test("namesMatch / resolvePresent are case-insensitive, prefix- and substring-tolerant, and never match on short tokens", () => {
  assert.ok(namesMatch("борин МЕДНЫЙ", "Борин Медный"));
  assert.ok(namesMatch("Борин", "Борин Медный"));
  assert.ok(namesMatch("Искра", "Искра Светлая"));
  assert.ok(!namesMatch("Ли", "Искра Светлая"));
  assert.ok(!namesMatch("Ведущий", "Искра Светлая"));
  assert.deepEqual(resolvePresent(ROSTER, undefined).map((c) => c.name), ROSTER.map((c) => c.name));
  assert.deepEqual(resolvePresent(ROSTER, ["Лира"]).map((c) => c.name), ["Лира Звёздная"]);
});

test("focalCharacters: max undefined (flag off) keeps every non-background character; max=2 (flag on) re-caps even if more raw actions carry a position", () => {
  const actions: CharacterAction[] = [
    { name: "A", position: "left" },
    { name: "B", position: "right" },
    { name: "C", position: "center" },
  ];
  const roster: ComposeCharacter[] = [{ name: "A" }, { name: "B" }, { name: "C" }];
  assert.deepEqual(focalCharacters(roster, actions).map((c) => c.name), ["A", "B", "C"]);
  assert.deepEqual(focalCharacters(roster, actions, 2).map((c) => c.name), ["A", "B"]);
});

test("a character absent from characterActions entirely is treated as background, not focal", () => {
  const prompt = composeImagePrompt({
    scene: "S.",
    roster: [{ name: "Ghost", visual: "A pale figure." }],
    presentNames: ["Ghost"],
    characterActions: [],
  });
  assert.match(prompt, /Other present party members stay in the background/);
  assert.doesNotMatch(prompt, /pale figure/);
});
