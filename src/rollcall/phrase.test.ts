// Intentional Cyrillic: this file proves Russian rollcall templates (ru) and Cyrillic character/player names.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildRollcallPhrase, countWords } from "./phrase.js";
import { validateRollcall, type RollcallSegment, type RollcallSlot } from "./rollcall-validator.js";

const LANGUAGES = ["ru", "en"] as const;

test("buildRollcallPhrase: every template is at least 5 words, for every supported language", () => {
  for (const language of LANGUAGES) {
    const host = buildRollcallPhrase({ characterName: "", isHost: true }, language);
    assert.ok(countWords(host) >= 5, `host phrase too short for ${language}: "${host}"`);

    const withPlayer = buildRollcallPhrase({ characterName: "Тобин", playerName: "Игрок А" }, language);
    assert.ok(countWords(withPlayer) >= 5, `with-player phrase too short for ${language}: "${withPlayer}"`);

    const withoutPlayer = buildRollcallPhrase({ characterName: "Тобин" }, language);
    assert.ok(countWords(withoutPlayer) >= 5, `without-player phrase too short for ${language}: "${withoutPlayer}"`);
  }
});

test("buildRollcallPhrase: different people get different phrases, each containing their own character name", () => {
  const a = buildRollcallPhrase({ characterName: "Тобин", playerName: "Игрок А" }, "ru");
  const b = buildRollcallPhrase({ characterName: "Села", playerName: "Игрок Г" }, "ru");
  assert.notEqual(a, b);
  assert.match(a, /Тобин/);
  assert.match(b, /Села/);
});

test("buildRollcallPhrase: no player name falls back to a character-only phrase, still containing the character name", () => {
  const phrase = buildRollcallPhrase({ characterName: "Эладор" }, "ru");
  assert.match(phrase, /Эладор/);
  assert.doesNotMatch(phrase, /Игрок А/);
});

test("buildRollcallPhrase: stable for the same names, changes only when a name changes", () => {
  const first = buildRollcallPhrase({ characterName: "Тобин", playerName: "Игрок А" }, "ru");
  const again = buildRollcallPhrase({ characterName: "Тобин", playerName: "Игрок А" }, "ru");
  assert.equal(first, again);

  const renamed = buildRollcallPhrase({ characterName: "Торин", playerName: "Игрок А" }, "ru");
  assert.notEqual(first, renamed);
});

test("buildRollcallPhrase: unrecognized language falls back to English templates", () => {
  const phrase = buildRollcallPhrase({ characterName: "Finn", playerName: "Taylor" }, "he");
  assert.match(phrase, /Finn/);
  assert.match(phrase, /Taylor/);
});

test("buildRollcallPhrase: host phrase uses neutral 'host' wording, not a D&D term", () => {
  const phrase = buildRollcallPhrase({ characterName: "", isHost: true }, "en");
  assert.match(phrase, /host/i);
  assert.doesNotMatch(phrase, /dungeon master|dm\b/i);
});

test("templated per-person phrases fix the shared-phrase validator failure from RollcallDialog.tsx:269 — every slot is now individually recognized", () => {
  const slots: RollcallSlot[] = [
    { characterId: "gm", characterName: "Ведущий", isHost: true, startTime: 0, endTime: 8, durationSeconds: 8 },
    { characterId: "c1", characterName: "Тобин", playerName: "Игрок А", startTime: 8, endTime: 16, durationSeconds: 8 },
    { characterId: "c2", characterName: "Мира", playerName: "Игрок В", startTime: 16, endTime: 24, durationSeconds: 8 },
    { characterId: "c3", characterName: "Села", playerName: "Игрок Б", startTime: 24, endTime: 32, durationSeconds: 8 },
  ];
  const segments: RollcallSegment[] = slots.map((slot, i) => ({
    start: slot.startTime + 0.5,
    end: slot.endTime - 0.5,
    speaker: i,
    text: slot.isHost ? buildRollcallPhrase({ characterName: "", isHost: true }, "ru") : buildRollcallPhrase({ characterName: slot.characterName, playerName: slot.playerName }, "ru"),
  }));

  const result = validateRollcall(slots, segments);
  assert.equal(result.verified, "ok");
  assert.equal(result.recognizedCount, 4);
});

test("old hardcoded shared phrase (pre-fix) fails the same slots — regression guard confirming the fix actually matters", () => {
  const slots: RollcallSlot[] = [
    { characterId: "gm", characterName: "Ведущий", isHost: true, startTime: 0, endTime: 8, durationSeconds: 8 },
    { characterId: "c1", characterName: "Тобин", playerName: "Игрок А", startTime: 8, endTime: 16, durationSeconds: 8 },
    { characterId: "c2", characterName: "Мира", playerName: "Игрок В", startTime: 16, endTime: 24, durationSeconds: 8 },
    { characterId: "c3", characterName: "Села", playerName: "Игрок Б", startTime: 24, endTime: 32, durationSeconds: 8 },
  ];
  const SHARED_LEGACY_PHRASE = "Меня зовут Игрок А, я играю за Тобина.";
  const segments: RollcallSegment[] = slots.map((slot, i) => ({
    start: slot.startTime + 0.5,
    end: slot.endTime - 0.5,
    speaker: i,
    text: slot.isHost ? "Я ведущий." : SHARED_LEGACY_PHRASE,
  }));

  const result = validateRollcall(slots, segments);
  assert.equal(result.verified, "failed");
  assert.ok(result.problems.some((p) => p.slotId === "c2"));
  assert.ok(result.problems.some((p) => p.slotId === "c3"));
});
