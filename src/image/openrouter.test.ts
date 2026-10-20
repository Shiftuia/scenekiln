import { test } from "node:test";
import assert from "node:assert/strict";
import { buildImageRequestBody } from "./openrouter.js";
import type { GenerateImageRequest } from "./provider.js";

const baseRequest: GenerateImageRequest = { prompt: "A tavern at dusk", aspectRatio: "16:9" };

test("flux.2-pro: seed is sent when provided, negative_prompt/resolution never sent", () => {
  const body = buildImageRequestBody("black-forest-labs/flux.2-pro", {
    ...baseRequest,
    negativePrompt: "blurry",
    seed: 42,
  });
  assert.deepEqual(body, {
    model: "black-forest-labs/flux.2-pro",
    prompt: "A tavern at dusk",
    aspect_ratio: "16:9",
    n: 1,
    seed: 42,
  });
});

test("image request adds OpenRouter user tracking without changing capability gating", () => {
  const body = buildImageRequestBody("black-forest-labs/flux.2-pro", { ...baseRequest, openRouterUser: "scenekiln-account-42" });
  assert.equal(body.user, "scenekiln-account-42");
});

test("a capable model serialises negative_prompt, seed, and resolution when provided", () => {
  const body = buildImageRequestBody(
    "fictional/capable-model",
    { ...baseRequest, negativePrompt: "blurry", seed: 42 },
    () => ({ negativePrompt: true, seed: true, resolution: true, maxReferences: 8 }),
  );
  assert.deepEqual(body, {
    model: "fictional/capable-model",
    prompt: "A tavern at dusk",
    aspect_ratio: "16:9",
    n: 1,
    negative_prompt: "blurry",
    seed: 42,
    resolution: "4K",
  });
});

test("seedream-5-0-lite (default model): resolution=4K and seed are sent, negative_prompt never sent", () => {
  const body = buildImageRequestBody("bytedance-seed/seedream-5-0-lite", {
    ...baseRequest,
    negativePrompt: "blurry",
    seed: 42,
  });
  assert.deepEqual(body, {
    model: "bytedance-seed/seedream-5-0-lite",
    prompt: "A tavern at dusk",
    aspect_ratio: "16:9",
    n: 1,
    seed: 42,
    resolution: "4K",
  });
});

test("unknown model id never serialises negativePrompt/seed/resolution even when passed (fail closed)", () => {
  const body = buildImageRequestBody("unlisted/model", { ...baseRequest, negativePrompt: "blurry", seed: 1 });
  assert.deepEqual(body, {
    model: "unlisted/model",
    prompt: "A tavern at dusk",
    aspect_ratio: "16:9",
    n: 1,
  });
});

test("flux.2-klein-4b (alternative model): seed is sent when provided, negative_prompt/resolution never sent", () => {
  const body = buildImageRequestBody("black-forest-labs/flux.2-klein-4b", {
    ...baseRequest,
    negativePrompt: "blurry",
    seed: 42,
  });
  assert.deepEqual(body, {
    model: "black-forest-labs/flux.2-klein-4b",
    prompt: "A tavern at dusk",
    aspect_ratio: "16:9",
    n: 1,
    seed: 42,
  });
});
