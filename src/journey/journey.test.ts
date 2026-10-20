import { test } from "node:test";
import assert from "node:assert/strict";
import { buildJourneyFromChunks, type JourneyEventKind } from "./journey.js";
import type { StoryLog } from "../pipelines/chunk/story.stage.js";

function chunk(overrides: {
  sessionSlug?: string;
  startedAt: string;
  isFull?: boolean;
  location: string;
  summary?: string;
  imageKey?: string;
  events?: StoryLog["events"];
}) {
  return {
    sessionSlug: overrides.sessionSlug ?? "s1",
    startedAt: overrides.startedAt,
    isFull: overrides.isFull ?? true,
    location: overrides.location,
    summary: overrides.summary,
    imageKey: overrides.imageKey,
    events: overrides.events ?? [],
  };
}

const fightEvent = (): StoryLog["events"][number] => ({ who: ["Борин"], action: "fought", kind: "fought", confidence: "high" });

test("trailhead(2) -> road with a fight(1) -> port(3) -> ship(1) yields 3 stops + 1 leg with a fight icon", () => {
  const chunks = [
    chunk({ startedAt: "2026-01-01T00:00:00Z", location: "Таверна" }),
    chunk({ startedAt: "2026-01-01T00:10:00Z", location: "Таверна" }),
    chunk({ startedAt: "2026-01-01T00:20:00Z", location: "", events: [fightEvent()] }),
    chunk({ startedAt: "2026-01-01T00:30:00Z", location: "Порт" }),
    chunk({ startedAt: "2026-01-01T00:40:00Z", location: "Порт" }),
    chunk({ startedAt: "2026-01-01T00:50:00Z", location: "Порт" }),
    chunk({ startedAt: "2026-01-01T01:00:00Z", location: "Корабль" }),
  ];
  const journey = buildJourneyFromChunks(chunks, []);
  assert.equal(journey.stops.length, 3);
  assert.equal(journey.legs.length, 2);
  const roadLeg = journey.legs.find((l) => l.fromStopId === journey.stops[0].id);
  assert.equal(roadLeg?.eventKind, "fight" satisfies JourneyEventKind);
});

test("a repeat visit to the same stop loops back instead of creating a duplicate", () => {
  const chunks = [
    chunk({ startedAt: "2026-01-01T00:00:00Z", location: "Таверна" }),
    chunk({ startedAt: "2026-01-01T00:10:00Z", location: "" }),
    chunk({ startedAt: "2026-01-01T00:20:00Z", location: "Порт" }),
    chunk({ startedAt: "2026-01-01T00:30:00Z", location: "" }),
    chunk({ startedAt: "2026-01-01T00:40:00Z", location: "Таверна" }),
  ];
  const journey = buildJourneyFromChunks(chunks, []);
  assert.equal(journey.stops.length, 2);
  const tavern = journey.stops.find((s) => s.name === "Таверна");
  assert.equal(tavern?.visitCount, 2);
  assert.equal(journey.legs.length, 2);
  assert.equal(journey.legs[1].toStopId, tavern?.id);
});

test("two spellings of the same place (case/underscore) fold into one stop even across separate visits", () => {
  const chunks = [
    chunk({ startedAt: "2026-01-01T00:00:00Z", location: "cloudhaven_port" }),
    chunk({ startedAt: "2026-01-01T00:10:00Z", location: "" }),
    chunk({ startedAt: "2026-01-01T00:20:00Z", location: "Cloudhaven Port" }),
  ];
  const journey = buildJourneyFromChunks(chunks, []);
  assert.equal(journey.stops.length, 1);
  assert.equal(journey.stops[0].visitCount, 2);
});

test("a passing location with no event and less than a full chunk drops into the leg, not a stop", () => {
  const chunks = [
    chunk({ startedAt: "2026-01-01T00:00:00Z", location: "Таверна" }),
    chunk({ startedAt: "2026-01-01T00:10:00Z", location: "Мост", isFull: false }),
    chunk({ startedAt: "2026-01-01T00:20:00Z", location: "Порт" }),
  ];
  const journey = buildJourneyFromChunks(chunks, []);
  assert.equal(journey.stops.length, 2);
  assert.ok(!journey.stops.some((s) => s.name === "Мост"));
});

test("session marks are returned independent of stop/leg computation", () => {
  const chunks = [chunk({ startedAt: "2026-01-01T00:00:00Z", location: "Таверна" })];
  const sessions = [{ sessionId: "s1", name: "Session 1", occurredAt: "2026-01-01T00:00:00Z" }];
  const journey = buildJourneyFromChunks(chunks, sessions);
  assert.deepEqual(journey.sessionMarks, sessions);
});

test("imageUrl construction normalizes leading slashes, redundant media prefixes, and skips blank keys", () => {
  const chunks = [
    chunk({ startedAt: "2026-01-01T00:00:00Z", location: "Stop 1", imageKey: "/campaign-1/sessions/s1/images/chunk-001.png" }),
    chunk({ startedAt: "2026-01-01T00:10:00Z", location: "Stop 2", imageKey: "media/campaign-1/sessions/s1/images/chunk-002.png" }),
    chunk({ startedAt: "2026-01-01T00:20:00Z", location: "Stop 3", imageKey: "campaign-1/sessions/s1/images/chunk-003.png" }),
    chunk({ startedAt: "2026-01-01T00:30:00Z", location: "Stop 4", imageKey: "   " }),
  ];
  const journey = buildJourneyFromChunks(chunks, []);
  assert.equal(journey.stops.find((s) => s.name === "Stop 1")?.imageUrl, "/media/campaign-1/sessions/s1/images/chunk-001.png");
  assert.equal(journey.stops.find((s) => s.name === "Stop 2")?.imageUrl, "/media/campaign-1/sessions/s1/images/chunk-002.png");
  assert.equal(journey.stops.find((s) => s.name === "Stop 3")?.imageUrl, "/media/campaign-1/sessions/s1/images/chunk-003.png");
  assert.equal(journey.stops.find((s) => s.name === "Stop 4")?.imageUrl, undefined);
});

