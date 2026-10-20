import { test } from "node:test";
import assert from "node:assert/strict";
import {
  resolveStyle,
  migrateLegacyStylePrompt,
  listStylePresets,
  CINEMATIC_FRAGMENT,
  LEGACY_CINEMATIC_FRAGMENT,
  DEFAULT_STYLE_PRESET_ID,
  CUSTOM_STYLE_PRESET_ID,
} from "./style-presets.js";

test("listStylePresets: 7 render presets in order plus custom always last", () => {
  const presets = listStylePresets();
  assert.equal(presets.length, 8);
  assert.deepEqual(presets.map((p) => p.id), ["cinematic", "dark_fantasy", "painted_fantasy", "watercolor", "comic", "anime", "storybook_ink", "custom"]);
  assert.equal(presets[presets.length - 1].id, CUSTOM_STYLE_PRESET_ID);
});

test("resolveStyle precedence: session wins over campaign, campaign wins over the cinematic fallback", () => {
  const session = resolveStyle({ stylePresetId: "comic" }, { stylePresetId: "anime" });
  assert.equal(session.presetId, "comic");
  assert.equal(session.source, "session");

  const campaign = resolveStyle(undefined, { stylePresetId: "anime" });
  assert.equal(campaign.presetId, "anime");
  assert.equal(campaign.source, "campaign");

  const fallback = resolveStyle(undefined, undefined);
  assert.equal(fallback.presetId, DEFAULT_STYLE_PRESET_ID);
  assert.equal(fallback.source, "fallback");
});

test("resolveStyle: styleCustomText resolves at the same level that supplied the winning preset id, never mixed", () => {
  const resolved = resolveStyle(
    { stylePresetId: "custom", styleCustomText: "session's own custom text" },
    { stylePresetId: "custom", styleCustomText: "campaign's custom text (must not be used)" },
  );
  assert.equal(resolved.presetId, "custom");
  assert.match(resolved.styleBlock, /session's own custom text/);
  assert.doesNotMatch(resolved.styleBlock, /campaign's custom text/);
});

test("resolveStyle: custom with empty text falls back to cinematic and warns", () => {
  const warnings: string[] = [];
  const resolved = resolveStyle({ stylePresetId: "custom", styleCustomText: "   " }, undefined, (w) => warnings.push(w));
  assert.equal(resolved.presetId, DEFAULT_STYLE_PRESET_ID);
  assert.equal(warnings.length, 1);
});

test("resolveStyle: unknown/removed preset id falls back to cinematic and warns, never throws", () => {
  const warnings: string[] = [];
  const resolved = resolveStyle({ stylePresetId: "steampunk" }, undefined, (w) => warnings.push(w));
  assert.equal(resolved.presetId, DEFAULT_STYLE_PRESET_ID);
  assert.equal(warnings.length, 1);
});

test("resolveStyle: cinematic fragment carries a medium opener and its fragment differs from the pre-audit legacy default", () => {
  const resolved = resolveStyle(undefined, { stylePresetId: "cinematic" });
  assert.equal(resolved.styleBlock, CINEMATIC_FRAGMENT);
  assert.equal(resolved.styleOpener, "A live-action film still.");
  assert.notEqual(CINEMATIC_FRAGMENT, LEGACY_CINEMATIC_FRAGMENT);
});

test("resolveStyle: prompt-writer toneHint is short, never the full fragment", () => {
  const resolved = resolveStyle(undefined, { stylePresetId: "comic" });
  assert.ok(resolved.toneHint.length < resolved.styleBlock.length);
  assert.doesNotMatch(resolved.styleBlock, new RegExp(resolved.toneHint.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "toneHint text should not literally appear inside the fragment for this preset");
});

test("resolveStyle: three distinct presets produce three distinct style blocks and tone hints", () => {
  const cinematic = resolveStyle(undefined, { stylePresetId: "cinematic" });
  const anime = resolveStyle(undefined, { stylePresetId: "anime" });
  const comic = resolveStyle(undefined, { stylePresetId: "comic" });
  const blocks = new Set([cinematic.styleBlock, anime.styleBlock, comic.styleBlock]);
  const hints = new Set([cinematic.toneHint, anime.toneHint, comic.toneHint]);
  assert.equal(blocks.size, 3);
  assert.equal(hints.size, 3);
});

test("migrateLegacyStylePrompt: exact legacy default maps to cinematic", () => {
  assert.deepEqual(migrateLegacyStylePrompt(LEGACY_CINEMATIC_FRAGMENT), { stylePresetId: "cinematic" });
});

test("migrateLegacyStylePrompt: empty/absent maps to cinematic", () => {
  assert.deepEqual(migrateLegacyStylePrompt(undefined), { stylePresetId: "cinematic" });
  assert.deepEqual(migrateLegacyStylePrompt("   "), { stylePresetId: "cinematic" });
});

test("migrateLegacyStylePrompt: a hand-edited value maps to custom with the legacy text preserved", () => {
  assert.deepEqual(migrateLegacyStylePrompt("A gritty charcoal sketch."), {
    stylePresetId: "custom",
    styleCustomText: "A gritty charcoal sketch.",
  });
});
