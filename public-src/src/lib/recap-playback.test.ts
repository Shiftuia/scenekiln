import assert from "node:assert/strict";
import test from "node:test";
import { activeSlideIndex, slideSeekMs, SLIDE_TRANSITION_MS, type RecapSlide } from "./recap-playback.js";

const slides: RecapSlide[] = [
  { imageUrl: "/one.jpg", caption: "First", startMs: 0, durationMs: 8_000 },
  { imageUrl: "/two.jpg", caption: "Second", startMs: 8_000, durationMs: 12_000 },
  { imageUrl: "/three.jpg", caption: "Third", startMs: 20_000, durationMs: 5_000 },
];

test("activeSlideIndex follows audio playback timing", () => {
  assert.equal(activeSlideIndex(slides, 0), 0);
  assert.equal(activeSlideIndex(slides, 7_999), 0);
  assert.equal(activeSlideIndex(slides, 8_000), 1);
  assert.equal(activeSlideIndex(slides, 99_000), 2);
});

test("activeSlideIndex keeps a visual frame during audio gaps and handles silent slides", () => {
  const withGap: RecapSlide[] = [
    { imageUrl: "/one.jpg", caption: "Silent", startMs: 100, durationMs: 500 },
    { imageUrl: "/two.jpg", caption: "Narrated", startMs: 1_000, durationMs: 400, audioUrl: "/two.mp3" },
  ];
  assert.equal(activeSlideIndex([], 100), -1);
  assert.equal(activeSlideIndex(withGap, 0), 0);
  assert.equal(activeSlideIndex(withGap, 500), 0);
  assert.equal(activeSlideIndex(withGap, 1_000), 1);
  assert.equal(activeSlideIndex(withGap, 2_000), 1);
});

test("slideSeekMs clamps slide navigation to valid audio positions", () => {
  assert.equal(slideSeekMs(slides, 1, -1), 0);
  assert.equal(slideSeekMs(slides, 1, 1), 20_000);
  assert.equal(slideSeekMs(slides, 0, -1), 0);
  assert.equal(slideSeekMs(slides, 2, 1), 20_000);
});

test("slideSeekMs safely handles edge cases including empty list and single slide", () => {
  assert.equal(slideSeekMs([], 0, 1), 0, "empty slide list seeks to 0");
  assert.equal(slideSeekMs([], 0, -1), 0, "empty slide list seeks to 0 backwards");

  const single: RecapSlide[] = [{ imageUrl: "/one.jpg", caption: "Only", startMs: 5_000, durationMs: 3_000 }];
  assert.equal(slideSeekMs(single, 0, -1), 5_000, "backward from 0 stays on startMs");
  assert.equal(slideSeekMs(single, 0, 1), 5_000, "forward past end stays on startMs");
});

test("slide transition constant provides audible gap between segment audio clips", () => {
  assert.equal(SLIDE_TRANSITION_MS, 400, "transition gap between clips matches decision doc (~400ms)");
});
