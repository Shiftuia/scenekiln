import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCarryoverText, CARRYOVER_MAX_CHARS } from "./carryover.js";
import type { StoryLog } from "../pipelines/chunk/story.stage.js";

test("buildCarryoverText returns undefined when the session never produced any scene state", () => {
  assert.equal(buildCarryoverText({ recentSummaries: [] }), undefined);
});

test("buildCarryoverText renders location, party, and key elements from the current scene", () => {
  const text = buildCarryoverText({
    currentScene: {
      location: "the mines",
      description: "collapsing tunnel",
      characters_present: [
        { name: "Aria", present: true },
        { name: "Bram", present: false },
      ],
      important_visual_elements: ["a glowing rune"],
    },
    recentSummaries: [],
  });
  assert.match(text!, /the mines — collapsing tunnel/);
  assert.match(text!, /Party: Aria/);
  assert.doesNotMatch(text!, /Bram/);
  assert.match(text!, /a glowing rune/);
});

test("buildCarryoverText prefers recent chunk summaries over lastSummary when both are present", () => {
  const text = buildCarryoverText({ lastSummary: "old", recentSummaries: ["fresh event"] });
  assert.match(text!, /fresh event/);
  assert.doesNotMatch(text!, /old/);
});

test("buildCarryoverText falls back to lastSummary when there are no recent chunk summaries", () => {
  const text = buildCarryoverText({ lastSummary: "the party regrouped", recentSummaries: [] });
  assert.match(text!, /the party regrouped/);
});

test("buildCarryoverText surfaces recentStories' present list, deduped across chunks, alongside the events line", () => {
  const story = (events: StoryLog["events"], present: string[]) =>
    ({ speakers: [], new_entities: [], meta_ignored: false, events, present }) as StoryLog;
  const text = buildCarryoverText({
    recentSummaries: [],
    recentStories: [
      story([{ who: ["Борин"], action: "fought", kind: "fought", confidence: "high" }], ["Борин", "Искра"]),
      story([], ["Искра", "Нил"]),
    ],
  });
  assert.match(text!, /Present: Борин, Искра, Нил/);
});

test("buildCarryoverText truncates to CARRYOVER_MAX_CHARS with a trailing ellipsis", () => {
  const text = buildCarryoverText({ lastSummary: "x".repeat(CARRYOVER_MAX_CHARS + 500), recentSummaries: [] })!;
  assert.ok(text.length <= CARRYOVER_MAX_CHARS + 1);
  assert.ok(text.endsWith("…"));
});
