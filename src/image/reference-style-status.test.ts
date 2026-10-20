import { test } from "node:test";
import assert from "node:assert/strict";
import { referenceStyleStatus } from "./reference-style-status.js";
import { hashStyleFragment } from "./image-recorder.js";
import type { ResolvedStyle } from "./style-presets.js";

const style: ResolvedStyle = {
  presetId: "cinematic",
  source: "campaign",
  styleOpener: "A live-action film still.",
  styleBlock: "Style: shot on an ARRI Alexa.",
  toneHint: "grounded photoreal",
};

test("no active reference reports no_reference", () => {
  assert.equal(referenceStyleStatus(undefined, style).kind, "no_reference");
});

test("uploaded/crop sources are own_photo regardless of any stored hash", () => {
  assert.equal(referenceStyleStatus({ source: "uploaded" }, style).kind, "own_photo");
  assert.equal(referenceStyleStatus({ source: "crop", styleFragmentHash: "whatever" }, style).kind, "own_photo");
});

test("generated reference with a matching style_fragment_hash is in_style", () => {
  const status = referenceStyleStatus({ source: "generated", stylePresetId: "cinematic", styleFragmentHash: hashStyleFragment(style.styleBlock) }, style);
  assert.equal(status.kind, "in_style");
});

test("generated reference with a stale/different hash is out_of_style and reports its own preset id", () => {
  const status = referenceStyleStatus({ source: "generated", stylePresetId: "dark_fantasy", styleFragmentHash: hashStyleFragment("some other style block") }, style);
  assert.equal(status.kind, "out_of_style");
  assert.equal(status.generatedStylePresetId, "dark_fantasy");
});

test("stylized reference with no stored hash at all is out_of_style, not a false in_style", () => {
  const status = referenceStyleStatus({ source: "stylized" }, style);
  assert.equal(status.kind, "out_of_style");
});
