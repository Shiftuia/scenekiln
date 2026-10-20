import { test } from "node:test";
import assert from "node:assert/strict";
import { checkChunkRollcallQuality } from "./chunk-quality.js";

const goodSpeakerMap = [
  { label: "Speaker 0", character: "Ведущий", confidence: "high" as const },
  { label: "Speaker 1", character: "Борин", confidence: "high" as const },
  { label: "Speaker 2", character: "Лира", confidence: "high" as const },
];

const goodBodySegments = [
  { start: 0, end: 10, speaker: 0, text: "Итак, вы стоите на перекрёстке..." },
  { start: 10, end: 20, speaker: 1, text: "Борин оглядывается по сторонам" },
  { start: 20, end: 30, speaker: 2, text: "Лира проверяет карту" },
];

test("checkChunkRollcallQuality: ok when all entries have characters and coverage is high", () => {
  const result = checkChunkRollcallQuality({
    rollcallCharacterIds: ["gm", "c1", "c2"],
    rollcallSpeakerMap: goodSpeakerMap,
    bodySegments: goodBodySegments,
    hasHostSlot: true,
  });
  assert.equal(result.quality, "ok");
  assert.equal(result.reasons.length, 0);
  assert.equal(result.verifiedEntries.length, 3);
});

test("checkChunkRollcallQuality: degraded when one entry has no character (text match failed)", () => {
  const speakerMap = [
    { label: "Speaker 0", character: "Ведущий", confidence: "high" as const },
    { label: "Speaker 1", character: null, confidence: "low" as const }, // failed
    { label: "Speaker 2", character: "Лира", confidence: "high" as const },
  ];
  const result = checkChunkRollcallQuality({
    rollcallCharacterIds: ["gm", "c1", "c2"],
    rollcallSpeakerMap: speakerMap,
    bodySegments: goodBodySegments,
    hasHostSlot: true,
  });
  assert.equal(result.quality, "degraded");
  assert.ok(result.reasons.some((r) => r.includes("no recognizable self-introduction")));
  // verifiedEntries only includes resolved ones
  assert.equal(result.verifiedEntries.length, 2);
});

test("checkChunkRollcallQuality: failed when two different rollcall characters share the same speaker label", () => {
  const speakerMap = [
    { label: "Speaker 0", character: "Борин", confidence: "high" as const },
    { label: "Speaker 0", character: "Лира", confidence: "high" as const }, // same label!
  ];
  const result = checkChunkRollcallQuality({
    rollcallCharacterIds: ["c1", "c2"],
    rollcallSpeakerMap: speakerMap,
    bodySegments: goodBodySegments,
    hasHostSlot: false,
  });
  assert.equal(result.quality, "failed");
  assert.ok(result.reasons.some((r) => r.includes("voices merged")));
});

test("checkChunkRollcallQuality: degraded when chunk body coverage is too low", () => {
  const bodySegments = [
    { start: 0, end: 10, speaker: 0, text: "Ведущий говорит" },
    { start: 10, end: 100, speaker: 5, text: "Длинный монолог неизвестного спикера" }, // speaker 5 not in rollcall
  ];
  const result = checkChunkRollcallQuality({
    rollcallCharacterIds: ["gm"],
    rollcallSpeakerMap: [{ label: "Speaker 0", character: "Ведущий", confidence: "high" as const }],
    bodySegments,
    minCoverage: 0.50,
  });
  assert.equal(result.quality, "degraded");
  assert.ok(result.reasons.some((r) => r.includes("coverage")));
});

test("checkChunkRollcallQuality: degraded when too many extra speakers in chunk body", () => {
  const bodySegments = [
    { start: 0, end: 10, speaker: 0, text: "Говорит спикер 0" },
    { start: 10, end: 20, speaker: 1, text: "Говорит спикер 1" },
    { start: 20, end: 30, speaker: 10, text: "Лишний спикер 10" },
    { start: 30, end: 40, speaker: 11, text: "Лишний спикер 11" },
    { start: 40, end: 50, speaker: 12, text: "Лишний спикер 12" },
  ];
  const speakerMap = [
    { label: "Speaker 0", character: "Борин", confidence: "high" as const },
    { label: "Speaker 1", character: "Лира", confidence: "high" as const },
  ];
  const result = checkChunkRollcallQuality({
    rollcallCharacterIds: ["c1", "c2"],
    rollcallSpeakerMap: speakerMap,
    bodySegments,
    maxExtraSpeakers: 1,
  });
  assert.equal(result.quality, "degraded");
  assert.ok(result.reasons.some((r) => r.includes("extra speaker")));
});

test("checkChunkRollcallQuality: host is not an extra speaker", () => {
  // Speaker 99 appears in body but is the "host" slot (considered expected)
  const bodySegments = [
    { start: 0, end: 10, speaker: 0, text: "Спикер 0" },
    { start: 10, end: 20, speaker: 99, text: "Мастер что-то говорит" },
  ];
  const speakerMap = [
    { label: "Speaker 0", character: "Борин", confidence: "high" as const },
    { label: "Speaker 99", character: "Ведущий", confidence: "high" as const },
  ];
  const result = checkChunkRollcallQuality({
    rollcallCharacterIds: ["c1", "gm"],
    rollcallSpeakerMap: speakerMap,
    bodySegments,
    hasHostSlot: true,
    maxExtraSpeakers: 1,
  });
  assert.equal(result.quality, "ok");
  assert.equal(result.reasons.length, 0);
});

test("checkChunkRollcallQuality: failed when ALL slots unresolved", () => {
  const speakerMap = [
    { label: "Speaker 0", character: null, confidence: "low" as const },
    { label: "Speaker 1", character: null, confidence: "low" as const },
    { label: "Speaker 2", character: null, confidence: "low" as const },
  ];
  const result = checkChunkRollcallQuality({
    rollcallCharacterIds: ["c1", "c2", "c3"],
    rollcallSpeakerMap: speakerMap,
    bodySegments: goodBodySegments,
  });
  assert.equal(result.quality, "failed");
  assert.ok(result.reasons.some((r) => r.includes("no recognizable self-introduction")));
});
