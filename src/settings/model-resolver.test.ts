import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveModel } from "./model-resolver.js";
import type { GlobalSettings } from "../types.js";

const BASE: GlobalSettings = {
  analystModel: "prod-analyst",
  promptWriterModel: "prod-writer",
  openrouterModel: "prod-analyst",
  transcriptionModel: "prod-stt",
  imageModel: "prod-image",
  factExtractionModel: "prod-extract",
  graphQaModel: "prod-qa",
  visualCardModel: "prod-visual",
  testMode: false,
  audioChunkDurationSeconds: 600,
};

test("resolveModel: test mode off always returns the production model for every category", () => {
  const settings: GlobalSettings = { ...BASE, testMode: false, testAnalystModel: "cheap-analyst", testSttModel: "cheap-stt" };
  assert.equal(resolveModel(settings, "analyst"), "prod-analyst");
  assert.equal(resolveModel(settings, "stt"), "prod-stt");
  assert.equal(resolveModel(settings, "promptWriter"), "prod-writer");
  assert.equal(resolveModel(settings, "factExtraction"), "prod-extract");
  assert.equal(resolveModel(settings, "graphQa"), "prod-qa");
  assert.equal(resolveModel(settings, "image"), "prod-image");
  assert.equal(resolveModel(settings, "visualCard"), "prod-visual");
});

test("resolveModel: test mode on returns each category's configured test override", () => {
  const settings: GlobalSettings = {
    ...BASE,
    testMode: true,
    testSttModel: "cheap-stt",
    testAnalystModel: "cheap-analyst",
    testPromptWriterModel: "cheap-writer",
    testFactExtractionModel: "cheap-extract",
    testGraphQaModel: "cheap-qa",
    testImageModel: "cheap-image",
    testVisualCardModel: "cheap-visual",
  };
  assert.equal(resolveModel(settings, "stt"), "cheap-stt");
  assert.equal(resolveModel(settings, "analyst"), "cheap-analyst");
  assert.equal(resolveModel(settings, "promptWriter"), "cheap-writer");
  assert.equal(resolveModel(settings, "factExtraction"), "cheap-extract");
  assert.equal(resolveModel(settings, "graphQa"), "cheap-qa");
  assert.equal(resolveModel(settings, "image"), "cheap-image");
  assert.equal(resolveModel(settings, "visualCard"), "cheap-visual");
});

test("resolveModel: test mode on but a category's override is unset/blank falls back to that category's production model", () => {
  const settings: GlobalSettings = { ...BASE, testMode: true, testAnalystModel: "  " };
  assert.equal(resolveModel(settings, "analyst"), "prod-analyst");
  assert.equal(resolveModel(settings, "image"), "prod-image"); // testImageModel entirely absent
});
