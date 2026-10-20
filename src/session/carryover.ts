import type { SceneAnalysis } from "../types.js";
import { describePresence } from "../llm/scene-state.js";

/** Chunks feeding a session's outbound carryover (see SessionManager.endSession()). */
export const CARRYOVER_CHUNK_COUNT = 3;
export const CARRYOVER_MAX_CHARS = 2000;

export interface BuildCarryoverInput {
  currentScene?: SceneAnalysis["current_scene"];
  lastSummary?: string;
  /** The last CARRYOVER_CHUNK_COUNT chunks' analyst summaries, oldest first. */
  recentSummaries: string[];
  recentStories?: import("../pipelines/chunk/story.stage.js").StoryLog[];
}

/**
 * Deterministic "previously on…" carryover a session leaves behind for
 * whichever session picks up the same campaign next (
 * "first variant — no paid call"): current scene state + the last few
 * chunks' summaries, no LLM re-summarization pass. Undefined when the
 * session never produced any scene state (nothing worth carrying over —
 * an empty/near-empty session must not seed the next one with junk).
 */
export function buildCarryoverText(input: BuildCarryoverInput): string | undefined {
  if (!input.currentScene && input.recentSummaries.length === 0 && !input.lastSummary && !input.recentStories?.length) return undefined;

  const parts: string[] = [];
  if (input.currentScene) {
    const present = input.currentScene.characters_present.filter((c) => c.present).map(describePresence);
    parts.push(`Where things stood: ${input.currentScene.location} — ${input.currentScene.description}`);
    if (present.length) parts.push(`Party: ${present.join(", ")}`);
    if (input.currentScene.important_visual_elements.length) {
      parts.push(`Key elements: ${input.currentScene.important_visual_elements.join(", ")}`);
    }
  }
  const storyEvents = input.recentStories?.flatMap((story) => story.events) ?? [];
  const storyPresent = [...new Set(input.recentStories?.flatMap((story) => story.present ?? []) ?? [])];
  if (storyEvents.length) {
    parts.push(`Recent events: ${storyEvents.map((event) => `${event.who.join(", ")} ${event.action}`).join("; ")}`);
    if (storyPresent.length) parts.push(`Present: ${storyPresent.join(", ")}`);
  } else if (input.recentSummaries.length) {
    parts.push(`Recent events: ${input.recentSummaries.join(" ")}`);
  } else if (input.lastSummary) {
    parts.push(`Last summary: ${input.lastSummary}`);
  }

  const text = parts.join("\n");
  return text.length > CARRYOVER_MAX_CHARS ? `${text.slice(0, CARRYOVER_MAX_CHARS).trimEnd()}…` : text;
}
