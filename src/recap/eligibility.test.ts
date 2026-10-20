import { test } from "node:test";
import assert from "node:assert/strict";
import { computeRecapEligibility } from "./eligibility.js";
import type { ChunkRecord } from "../types.js";

function chunk(overrides: Partial<ChunkRecord> = {}): ChunkRecord {
  return { id: "c1", index: 0, audioPath: "/a.wav", status: "DONE", startedAt: "t", ...overrides };
}

test("no images: not eligible", () => {
  assert.equal(computeRecapEligibility({ chunks: [chunk({ imagePath: undefined })] }).recapEligible, false);
});

test("below coverage threshold (mostly uncaptioned images): not eligible", () => {
  const chunks = [
    chunk({ id: "c1", imagePath: "/a.png", recapCaption: "cap" }),
    chunk({ id: "c2", imagePath: "/b.png" }),
    chunk({ id: "c3", imagePath: "/c.png" }),
  ];
  // 1/3 captioned = 0.33 < default 0.5
  assert.equal(computeRecapEligibility({ chunks }).recapEligible, false);
});

test("meets coverage threshold: eligible", () => {
  const chunks = [
    chunk({ id: "c1", imagePath: "/a.png", recapCaption: "cap" }),
    chunk({ id: "c2", imagePath: "/b.png", recapCaption: "cap" }),
    chunk({ id: "c3", imagePath: "/c.png" }),
  ];
  assert.equal(computeRecapEligibility({ chunks }).recapEligible, true);
});

test("custom config: minImages gate applies before coverage", () => {
  const chunks = [chunk({ id: "c1", imagePath: "/a.png", recapCaption: "cap" })];
  assert.equal(computeRecapEligibility({ chunks }, { minImages: 2, captionCoverageMin: 0.5 }).recapEligible, false);
});

test("Card 4 step 5: an off_topic chunk's image is excluded from the recap eligibility count even if it somehow has an imagePath", () => {
  const chunks = [
    chunk({ id: "c1", imagePath: "/a.png", recapCaption: "cap" }),
    chunk({ id: "c2", imagePath: "/b.png", recapCaption: "cap", offTopic: true }),
  ];
  const result = computeRecapEligibility({ chunks });
  assert.equal(result.imageCount, 1, "the off_topic chunk's image must not count toward eligibility");
  assert.equal(result.recapEligible, true);
});

test("recapIneligibleReason is undefined when eligible", () => {
  const chunks = [chunk({ id: "c1", imagePath: "/a.png", recapCaption: "cap" })];
  assert.equal(computeRecapEligibility({ chunks }).recapIneligibleReason, undefined);
});

test("recapIneligibleReason names the missing-image case", () => {
  const chunks = [chunk({ imagePath: undefined })];
  assert.match(computeRecapEligibility({ chunks }).recapIneligibleReason!, /no images/);
});

test("recapIneligibleReason reports N of M captioned when images exist but coverage is short", () => {
  const chunks = [
    chunk({ id: "c1", imagePath: "/a.png", recapCaption: "cap" }),
    chunk({ id: "c2", imagePath: "/b.png" }),
    chunk({ id: "c3", imagePath: "/c.png" }),
  ];
  assert.match(computeRecapEligibility({ chunks }).recapIneligibleReason!, /1 of 3/);
});
