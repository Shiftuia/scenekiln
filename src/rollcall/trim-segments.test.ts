// Intentional Cyrillic: this file proves Russian self-intro matching of Cyrillic character names.
import { test } from "node:test";
import assert from "node:assert/strict";
import { trimPrefixSegments } from "./trim-segments.js";
import type { TranscriptSegment } from "../transcription/provider.js";

test("real segments after the prefix are kept with timecodes shifted back", () => {
  const segments: TranscriptSegment[] = [
    { start: 0, end: 3, text: "Меня зовут Игрок А, я играю за Тобина", speaker: 0 },
    { start: 3.5, end: 6, text: "Я Тейлор, играю за Селу", speaker: 1 },
    // Real chunk starts at 6.6s
    { start: 6.6, end: 10, text: "Ладно, идём в подземелье", speaker: 0 },
    { start: 10, end: 14, text: "Осторожно, там ловушка", speaker: 1 },
  ];
  const result = trimPrefixSegments(segments, 6.6, [
    { characterId: "c1", characterName: "Тобин" },
    { characterId: "c2", characterName: "Села" },
  ]);
  assert.equal(result.segments.length, 2);
  assert.equal(result.segments[0].start, 0);
  assert.equal(result.segments[0].text, "Ладно, идём в подземелье");
  assert.equal(Math.round(result.segments[1].start * 10) / 10, 3.4);
  assert.equal(Math.round(result.segments[1].end * 10) / 10, 7.4);
});

test("a segment straddling the prefix boundary is kept, clamped to start at 0 (never dropped)", () => {
  const segments: TranscriptSegment[] = [
    { start: 0, end: 5, text: "intro", speaker: 0 },
    // Straddles the 5s boundary — must be kept, not discarded.
    { start: 4, end: 8, text: "real words spanning the cut", speaker: 0 },
  ];
  const result = trimPrefixSegments(segments, 5, []);
  assert.equal(result.segments.length, 1);
  assert.equal(result.segments[0].start, 0);
  assert.equal(result.segments[0].text, "real words spanning the cut");
});

test("speaker map resolves a prefix speaker to a character by matching the self-intro text", () => {
  const segments: TranscriptSegment[] = [
    { start: 0, end: 3, text: "Меня зовут Игрок А, я играю за Тобина", speaker: 0 },
    { start: 3.2, end: 6, text: "Привет, я Тейлор, мой персонаж — Села", speaker: 1 },
    { start: 6.5, end: 9, text: "начинаем", speaker: 0 },
  ];
  const result = trimPrefixSegments(segments, 6.2, [
    { characterId: "c1", characterName: "Тобин" },
    { characterId: "c2", characterName: "Села" },
  ]);
  assert.equal(result.speakerMap.length, 2);
  const speaker0 = result.speakerMap.find((s) => s.label === "Speaker 0")!;
  const speaker1 = result.speakerMap.find((s) => s.label === "Speaker 1")!;
  assert.equal(speaker0.character, "Тобин");
  assert.equal(speaker0.confidence, "high");
  assert.equal(speaker1.character, "Села");
  assert.equal(speaker1.confidence, "high");
});

test("an unmatched prefix speaker maps to null with low confidence, never a guessed name", () => {
  const segments: TranscriptSegment[] = [
    { start: 0, end: 3, text: "какая-то фраза без имени персонажа", speaker: 0 },
  ];
  const result = trimPrefixSegments(segments, 3, [{ characterId: "c1", characterName: "Тобин" }]);
  assert.equal(result.speakerMap.length, 1);
  assert.equal(result.speakerMap[0].character, null);
  assert.equal(result.speakerMap[0].confidence, "low");
});

test("aliases (e.g. playerName) also count as a match", () => {
  const segments: TranscriptSegment[] = [
    { start: 0, end: 3, text: "Меня зовут Игрок А", speaker: 0 },
  ];
  const result = trimPrefixSegments(segments, 3, [
    { characterId: "c1", characterName: "Тобин", aliases: ["Игрок А"] },
  ]);
  assert.equal(result.speakerMap[0].character, "Тобин");
  assert.equal(result.speakerMap[0].confidence, "high");
});

test("segments entirely before the prefix duration produce no real segments", () => {
  const segments: TranscriptSegment[] = [{ start: 0, end: 2, text: "intro only", speaker: 0 }];
  const result = trimPrefixSegments(segments, 5, []);
  assert.equal(result.segments.length, 0);
});
