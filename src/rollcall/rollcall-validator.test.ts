import { test } from "node:test";
import assert from "node:assert/strict";
import { validateRollcall, type RollcallSlot, type RollcallSegment } from "./rollcall-validator.js";

function makeSlots(): RollcallSlot[] {
  return [
    { characterId: "gm", characterName: "Ведущий", isHost: true, startTime: 0, endTime: 5, durationSeconds: 5 },
    { characterId: "c1", characterName: "Борин", playerName: "Игрок А", startTime: 5, endTime: 10, durationSeconds: 5 },
    { characterId: "c2", characterName: "Лира", playerName: "Игрок Г", startTime: 10, endTime: 15, durationSeconds: 5 },
    { characterId: "c3", characterName: "Эладор", playerName: "Лена", startTime: 15, endTime: 20, durationSeconds: 5 },
    { characterId: "c4", characterName: "Финн", playerName: "Коля", startTime: 20, endTime: 25, durationSeconds: 5 },
  ];
}

test("validateRollcall: 5/5 ok when each slot introduces character and distinct speakers are assigned", () => {
  const slots = makeSlots();
  const segments: RollcallSegment[] = [
    { start: 0.5, end: 4.5, speaker: 0, text: "Привет всем, я ведущий сегодняшней игры" },
    { start: 5.5, end: 9.5, speaker: 1, text: "Меня зовут Игрок А, я играю за Борина" },
    { start: 10.5, end: 14.5, speaker: 2, text: "Я Игрок Г, играю за Лира" },
    { start: 15.5, end: 19.5, speaker: 3, text: "Я Лена, мой персонаж Эладор" },
    { start: 20.5, end: 24.5, speaker: 4, text: "Всем привет, я играю за Финна" },
  ];

  const result = validateRollcall(slots, segments);
  assert.equal(result.verified, "ok");
  assert.equal(result.recognizedCount, 5);
  assert.equal(result.totalCount, 5);
  assert.match(result.summary, /Recognized 5 of 5/);
  assert.equal(result.problems.length, 0);
});

test("validateRollcall: не распознан when slot has no speech or character name is missing", () => {
  const slots = makeSlots();
  const segments: RollcallSegment[] = [
    { start: 0.5, end: 4.5, speaker: 0, text: "Я ведущий" },
    // Slot 1 (Борин) is silent/missing
    { start: 10.5, end: 14.5, speaker: 2, text: "Я Игрок Г, играю за Лира" },
    // Slot 3 (Эладор) says phrase without character name
    { start: 15.5, end: 19.5, speaker: 3, text: "Привет, я просто тут сижу" },
    { start: 20.5, end: 24.5, speaker: 4, text: "Я играю за Финна" },
  ];

  const result = validateRollcall(slots, segments);
  assert.equal(result.verified, "failed");
  const pTur = result.problems.find((p) => p.slotId === "c1");
  assert.ok(pTur);
  assert.equal(pTur.kind, "unrecognized");
  assert.match(pTur.message, /Could not make out the slot for Борин/);

  const pElador = result.problems.find((p) => p.slotId === "c3");
  assert.ok(pElador);
  assert.equal(pElador.kind, "unrecognized");
  assert.match(pElador.message, /Could not make out the slot for Эладор/);
});

test("validateRollcall: лишний голос (6 голосов на 5 слотов)", () => {
  const slots = makeSlots();
  const segments: RollcallSegment[] = [
    { start: 0.5, end: 4.5, speaker: 0, text: "Я ведущий" },
    { start: 5.5, end: 9.5, speaker: 1, text: "Я играю за Борина" },
    { start: 10.5, end: 14.5, speaker: 2, text: "Я играю за Лира" },
    { start: 15.5, end: 19.5, speaker: 3, text: "Я Эладор" },
    { start: 20.5, end: 23.0, speaker: 4, text: "Я Финн" },
    { start: 23.5, end: 24.8, speaker: 5, text: "Ой извините фоновый шум" }, // 6th speaker
  ];

  const result = validateRollcall(slots, segments);
  assert.equal(result.verified, "failed");
  const pExtra = result.problems.find((p) => p.kind === "extra_voice");
  assert.ok(pExtra);
  assert.match(pExtra.message, /Heard 6 voices for 5 people/);
});

test("validateRollcall: слились (2 слота получили 1 метку спикера)", () => {
  const slots = makeSlots();
  const segments: RollcallSegment[] = [
    { start: 0.5, end: 4.5, speaker: 0, text: "Я ведущий" },
    { start: 5.5, end: 9.5, speaker: 1, text: "Я играю за Борина" },
    // Slot 2 (Лира) is also assigned speaker 1!
    { start: 10.5, end: 14.5, speaker: 1, text: "Я играю за Лира" },
    { start: 15.5, end: 19.5, speaker: 2, text: "Я Эладор" },
    { start: 20.5, end: 24.5, speaker: 3, text: "Я Финн" },
  ];

  const result = validateRollcall(slots, segments);
  assert.equal(result.verified, "failed");
  const pMerged = result.problems.find((p) => p.kind === "voices_merged");
  assert.ok(pMerged);
  assert.match(pMerged.message, /The voices of Борин and Лира aren't distinguishable/);
});

test("validateRollcall: имя другого персонажа в слоте (перепутали очередь)", () => {
  const slots = makeSlots();
  const segments: RollcallSegment[] = [
    { start: 0.5, end: 4.5, speaker: 0, text: "Я ведущий" },
    // Slot 1 (Борин) says "играю за Лира"
    { start: 5.5, end: 9.5, speaker: 1, text: "Я Игрок Г, играю за Лира" },
    { start: 10.5, end: 14.5, speaker: 2, text: "Я Лира" },
    { start: 15.5, end: 19.5, speaker: 3, text: "Я Эладор" },
    { start: 20.5, end: 24.5, speaker: 4, text: "Я Финн" },
  ];

  const result = validateRollcall(slots, segments);
  assert.equal(result.verified, "failed");
  const pWrong = result.problems.find((p) => p.kind === "wrong_name");
  assert.ok(pWrong);
  assert.equal(pWrong.slotId, "c1");
  assert.match(pWrong.message, /In the slot for Борин, «Лира» was heard — wrong turn\?/);
});

test("validateRollcall: неизвестное имя — подсказка, не ошибка", () => {
  const slots = makeSlots();
  const segments: RollcallSegment[] = [
    { start: 0.5, end: 4.5, speaker: 0, text: "Я ведущий" },
    { start: 5.5, end: 9.5, speaker: 1, text: "Меня зовут Вася, я играю за Борина" }, // "Вася" is not in roster player names
    { start: 10.5, end: 14.5, speaker: 2, text: "Я Игрок Г, играю за Лира" },
    { start: 15.5, end: 19.5, speaker: 3, text: "Я Лена, мой персонаж Эладор" },
    { start: 20.5, end: 24.5, speaker: 4, text: "Я Коля, играю за Финна" },
  ];

  const result = validateRollcall(slots, segments);
  // Unkown name is just a hint, so overall verified is ok!
  assert.equal(result.verified, "ok");
  const pUnknown = result.problems.find((p) => p.kind === "unknown_name");
  assert.ok(pUnknown);
  assert.equal(pUnknown.isHint, true);
  assert.match(pUnknown.message, /«Вася» was heard, but there's no such player in the roster — who is this\?/);
});

test("validateRollcall: два игрока с одинаковым именем — не ошибка", () => {
  const slots: RollcallSlot[] = [
    { characterId: "c1", characterName: "Борин", playerName: "Игрок А", startTime: 0, endTime: 5, durationSeconds: 5 },
    { characterId: "c2", characterName: "Лира", playerName: "Игрок А", startTime: 5, endTime: 10, durationSeconds: 5 },
  ];
  const segments: RollcallSegment[] = [
    { start: 0.5, end: 4.5, speaker: 0, text: "Я Игрок А, играю за Борина" },
    { start: 5.5, end: 9.5, speaker: 1, text: "Я тоже Игрок А, играю за Лира" },
  ];

  const result = validateRollcall(slots, segments);
  assert.equal(result.verified, "ok");
  assert.equal(result.problems.filter((p) => !p.isHint).length, 0);
});

test("validateRollcall: два персонажа с одинаковым именем — отключение сопоставления по тексту, не ошибка", () => {
  const slots: RollcallSlot[] = [
    { characterId: "c1", characterName: "Воин", playerName: "Игрок А", startTime: 0, endTime: 5, durationSeconds: 5 },
    { characterId: "c2", characterName: "Воин", playerName: "Игрок Г", startTime: 5, endTime: 10, durationSeconds: 5 },
  ];
  const segments: RollcallSegment[] = [
    { start: 0.5, end: 4.5, speaker: 0, text: "Привет я воин первый" },
    { start: 5.5, end: 9.5, speaker: 1, text: "Привет я воин второй" },
  ];

  const result = validateRollcall(slots, segments);
  assert.equal(result.verified, "ok");
  assert.equal(result.problems.length, 0);
});
