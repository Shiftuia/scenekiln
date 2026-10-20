import type { GlobalSettings } from "../types.js";

/** The six model-selection categories test mode overrides — one per call site audited in task 4. */
export type ModelCategory = "stt" | "analyst" | "promptWriter" | "factExtraction" | "story" | "graphQa" | "image" | "visualCard";

const TEST_FIELD: Record<ModelCategory, keyof GlobalSettings> = {
  stt: "testSttModel",
  analyst: "testAnalystModel",
  promptWriter: "testPromptWriterModel",
  factExtraction: "testFactExtractionModel",
  story: "testStoryModel",
  graphQa: "testGraphQaModel",
  image: "testImageModel",
  visualCard: "testVisualCardModel",
};

const PROD_FIELD: Record<ModelCategory, keyof GlobalSettings> = {
  stt: "transcriptionModel",
  analyst: "analystModel",
  promptWriter: "promptWriterModel",
  factExtraction: "factExtractionModel",
  story: "storyModel",
  graphQa: "graphQaModel",
  image: "imageModel",
  visualCard: "visualCardModel",
};

/**
 * Single resolver every model call site routes through (task 4 hard
 * requirement — audit list in the completion comment). When settings.testMode
 * is on, the category's test* override wins if set and non-empty; otherwise
 * falls back to the production model for that category so an unconfigured
 * test override never breaks a call.
 */
export function resolveModel(settings: GlobalSettings, category: ModelCategory): string | undefined {
  if (settings.testMode) {
    const testValue = settings[TEST_FIELD[category]] as string | undefined;
    if (testValue?.trim()) return testValue.trim();
  }
  const prodValue = settings[PROD_FIELD[category]] as string | undefined;
  return prodValue?.trim() || undefined;
}
