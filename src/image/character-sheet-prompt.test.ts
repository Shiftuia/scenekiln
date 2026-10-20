import { test } from "node:test";
import assert from "node:assert/strict";
import { composeCharacterSheetPrompt, CHARACTER_SHEET_ASPECT_RATIO } from "./character-sheet-prompt.js";
import type { ResolvedStyle } from "./style-presets.js";

const style: ResolvedStyle = {
  presetId: "cinematic",
  source: "campaign",
  styleOpener: "A live-action film still.",
  styleBlock: "Style: shot on an ARRI Alexa.",
  toneHint: "grounded photoreal",
};

test("CHARACTER_SHEET_ASPECT_RATIO is a supported OpenRouter aspect ratio", () => {
  assert.equal(CHARACTER_SHEET_ASPECT_RATIO, "3:2");
});

test("text-only prompt (no photo) opens with style, then anchor+visual, then style block; no photo phrasing", () => {
  const prompt = composeCharacterSheetPrompt({ anchor: "the stocky dwarf man", visual: "Broad build, braided auburn beard.", style });
  assert.match(prompt, /^A live-action film still\./);
  assert.match(prompt, /Character reference sheet:/);
  assert.match(prompt, /the stocky dwarf man\./);
  assert.match(prompt, /Broad build, braided auburn beard\./);
  assert.match(prompt, /Style: shot on an ARRI Alexa\./);
  assert.doesNotMatch(prompt, /this exact person/i);
});

test("photo-reference prompt uses 'this exact person from image 1' and includes the anchor as a signature line", () => {
  const prompt = composeCharacterSheetPrompt({ anchor: "the tall half-elf woman with a longbow", visual: "unused when a photo is given", style, photoReference: true });
  assert.match(prompt, /this exact person from image 1/i);
  assert.match(prompt, /keep their face, build, hair and outfit/i);
  assert.match(prompt, /Signature: the tall half-elf woman with a longbow\./);
  assert.doesNotMatch(prompt, /unused when a photo is given/);
});

test("photo-reference prompt with no anchor omits the Signature line", () => {
  const prompt = composeCharacterSheetPrompt({ style, photoReference: true });
  assert.match(prompt, /this exact person from image 1/i);
  assert.doesNotMatch(prompt, /Signature:/);
});

test("missing anchor falls back to the visual card alone", () => {
  const prompt = composeCharacterSheetPrompt({ visual: "Short, wiry, red hair.", style });
  assert.match(prompt, /Short, wiry, red hair\./);
});

test("custom style preset (no styleOpener) still composes cleanly", () => {
  const customStyle: ResolvedStyle = { presetId: "custom", source: "campaign", styleBlock: "Custom look.", toneHint: "custom" };
  const prompt = composeCharacterSheetPrompt({ anchor: "the elf woman in a hooded cloak", style: customStyle });
  assert.doesNotMatch(prompt, /^\n/);
  assert.match(prompt, /Character reference sheet:/);
  assert.match(prompt, /Custom look\./);
});
