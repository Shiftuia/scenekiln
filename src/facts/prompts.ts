import { loadPromptFile, type PromptFile } from "../llm/prompts.js";

export type FactPromptFile = PromptFile;

let cached: { extractor: FactPromptFile; reducer: FactPromptFile } | undefined;

/** Loaded once per process (startup / first use), same convention as llm/prompts.ts getPrompts(). */
export function getFactPrompts(): { extractor: FactPromptFile; reducer: FactPromptFile } {
  if (!cached) {
    cached = { extractor: loadPromptFile("fact-extractor"), reducer: loadPromptFile("fact-reducer") };
  }
  return cached;
}
