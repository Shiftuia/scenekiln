import { test } from "node:test";
import assert from "node:assert/strict";
import { getImageModelCapabilities } from "./model-capabilities.js";

test("flux.2-pro supports seed and 8 references but not negativePrompt or resolution", () => {
  assert.deepEqual(getImageModelCapabilities("black-forest-labs/flux.2-pro"), {
    negativePrompt: false,
    seed: true,
    resolution: false,
    maxReferences: 8,
  });
});

test("seedream-5-0-lite (default model) supports resolution, seed and 14 references but not negativePrompt", () => {
  assert.deepEqual(getImageModelCapabilities("bytedance-seed/seedream-5-0-lite"), {
    negativePrompt: false,
    seed: true,
    resolution: true,
    maxReferences: 14,
  });
});

test("unknown model id defaults to unsupported for negativePrompt/seed/resolution (fail closed) with a conservative 4-reference cap", () => {
  assert.deepEqual(getImageModelCapabilities("some/unlisted-model"), {
    negativePrompt: false,
    seed: false,
    resolution: false,
    maxReferences: 4,
  });
});

test("flux.2-klein-4b (alternative model) supports seed and 4 references but not negativePrompt/resolution (OpenRouter's Supported Parameters table)", () => {
  assert.deepEqual(getImageModelCapabilities("black-forest-labs/flux.2-klein-4b"), {
    negativePrompt: false,
    seed: true,
    resolution: false,
    maxReferences: 4,
  });
});
