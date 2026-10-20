import { test } from "node:test";
import assert from "node:assert/strict";
import { isModerationError, sanitizeImagePrompt, sanitizeImagePromptDetailed } from "./prompt-sanitizer.js";

test("isModerationError recognizes the real production log line", () => {
  const err = new Error(
    "OpenRouter request failed (400): Black Forest Labs blocked this request: it was flagged for graphic violence.",
  );
  assert.equal(isModerationError(err), true);
});

test("isModerationError does not misclassify unrelated 400s or other errors", () => {
  assert.equal(isModerationError(new Error("OpenRouter request failed (400): invalid aspect_ratio")), false);
  assert.equal(isModerationError(new Error("OpenRouter request failed (401): unauthorized")), false);
  assert.equal(isModerationError(new Error("OpenRouter request timed out after 120s")), false);
  assert.equal(isModerationError(new Error("network down")), false);
});

test("sanitizeImagePrompt strips graphic gore/violence language while preserving the rest of the scene", () => {
  const prompt =
    "A blood-soaked battlefield strewn with corpses, gore and severed limbs, a brutal massacre lit by dramatic torchlight, tension in the air.";
  const sanitized = sanitizeImagePrompt(prompt);
  assert.doesNotMatch(sanitized, /blood|gore|corpses|severed limbs|brutal|massacre/i);
  // atmosphere/mood language survives untouched
  assert.match(sanitized, /dramatic torchlight/);
  assert.match(sanitized, /tension in the air/);
});

test("sanitizeImagePrompt strips explicit/nudity language", () => {
  const sanitized = sanitizeImagePrompt("A nude figure in an explicit pose.");
  assert.doesNotMatch(sanitized, /nude|explicit/i);
});

test("sanitizeImagePrompt is a no-op for an already-clean prompt", () => {
  const prompt = "A fierce, high-stakes clash of blades in a torchlit hall, dramatic lighting, dust in the air.";
  assert.equal(sanitizeImagePrompt(prompt), prompt);
  assert.deepEqual(sanitizeImagePromptDetailed(prompt), { prompt, replaced: [] });
});

test("sanitizeImagePromptDetailed reports the replaced terms in prompt order and keeps newlines", () => {
  const prompt = "Scene: a bleeding, wounded knight beside a pile of skulls; carnage and severed banners.\n\n- Knight: Human man. Now: clutching an open wound.";
  const { prompt: out, replaced } = sanitizeImagePromptDetailed(prompt);
  assert.doesNotMatch(out, /bleeding|wounded|skulls|carnage|severed|wound\b/i);
  assert.match(out, /beside heaps of old bones/);
  assert.match(out, /\n\n- Knight: Human man\. Now: clutching bandaged injuries\./);
  assert.deepEqual(replaced, ["bleeding", "wounded", "a pile of skulls", "carnage", "severed", "an open wound"]);
});

test("allowBlood keeps non-graphic blood on the preventive pass, but gore is always removed and blood is removed on moderation retry", () => {
  const prompt = "Blood on a blade beside a bleeding cut, gore and severed limbs.";
  const preventive = sanitizeImagePromptDetailed(prompt, "preventive", true);
  assert.match(preventive.prompt, /Blood on a blade beside a bleeding cut/);
  assert.doesNotMatch(preventive.prompt, /gore|severed limbs/i);
  assert.deepEqual(preventive.replaced, ["gore", "severed limbs"]);

  const retry = sanitizeImagePromptDetailed(preventive.prompt, "moderation-retry", true);
  assert.doesNotMatch(retry.prompt, /blood|bleeding|gore|severed limbs/i);
  assert.deepEqual(retry.replaced, ["blood", "bleeding"]);
});

test("the preventive tier leaves violence verbs alone; the moderation-retry tier strips them", () => {
  const prompt = "The rogue kills the guard; a dead horse lies in the mud, screaming villagers flee.";
  assert.equal(sanitizeImagePrompt(prompt), prompt);
  const retry = sanitizeImagePromptDetailed(prompt, "moderation-retry");
  assert.doesNotMatch(retry.prompt, /\bkills\b|\bdead\b|\bscreaming\b/);
  assert.match(retry.prompt, /villagers flee/);
  assert.deepEqual(retry.replaced, ["kills", "dead", "screaming"]);
});
