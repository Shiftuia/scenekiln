import assert from "node:assert/strict";
import { test } from "node:test";
import { makeStoryStage, StoryLogSchema, STORY_MAX_TOKENS } from "./story.stage.js";
import { runStage } from "../core/runner.js";
import type { LLMCompletionRequest } from "../../llm/provider.js";

const story = StoryLogSchema.parse({ speakers: [{ speaker: "Speaker 0", character: "Tobin", confidence: "high" }], events: [{ who: ["Tobin"], action: "handed over the ring", target: "Mira", where: null, kind: "gave", confidence: "medium" }], new_entities: [], meta_ignored: false });

test("an invalid event field (bad confidence enum) is coerced to a safe default via lenient coercion, not failed, and the model is called only once (no repeat call)", async () => {
  const writes: { status: string; error: string }[] = [];
  let completeCalls = 0;
  const pool = { async query(sql: string, params: unknown[] = []) {
    if (sql.includes("SELECT output")) return { rows: [] };
    if (sql.includes("INSERT INTO stage_results")) { writes.push({ status: params[12] as string, error: params[13] as string }); return { rows: [] }; }
    throw new Error(`unexpected graph mutation: ${sql}`);
  } };
  const stage = makeStoryStage({ name: "story", version: "2", text: "Return JSON" });
  const result = await runStage(stage, { transcript: "hello", roster: [], location: "", language: "en", model: "mock" }, { campaignId: "camp", sessionId: 1, chunkIndex: 0 }, {
    // structured-repair's lenientCoerce is what rescues this response, folding the
    // unrecognised confidence to "low" — no repeat model call happens (rev2).
    llm: { async complete(req) { completeCalls++; assert.ok(req.jsonSchema); return JSON.stringify({ ...story, events: [{ ...story.events[0], confidence: "certain", evidence: null }] }); } },
    resolveModel: () => undefined, logger: () => undefined, now: () => new Date(),
  }, { pool: pool as never });
  assert.equal(result.output.events[0].confidence, "low");
  assert.equal(completeCalls, 1, "a schema-invalid response must not trigger a second (paid) model call");
  assert.equal(writes.length, 1);
  assert.equal(writes[0].status, "ok");
});

test("a response truncated mid-speaker (missing confidence on speakers[0], no events/new_entities/meta_ignored at all) is rescued by lenient coercion, not dropped — chunk-008 (01.10)", async () => {
  // The real raw response was cut off right after `"confidence":` on the first speaker.
  const truncated = '{\n  "speakers": [\n    {\n      "speaker": "Speaker 0",\n      "character": null,\n      "confidence":';
  const stage = makeStoryStage({ name: "story", version: "1", text: "Only world events" });
  const result = await stage.run({ transcript: "t", roster: [], location: "", language: "en", model: "m" }, {
    llm: { async complete() { return truncated; } },
    resolveModel: () => undefined, logger: () => undefined, now: () => new Date(),
  });
  assert.equal(result.output.speakers[0].confidence, "low");
  assert.equal(result.output.speakers[0].speaker, "Speaker 0");
  assert.deepEqual(result.output.events, []);
  assert.equal(result.output.meta_ignored, true);
});

test("story stage uses transcript and previous story, returns validated events and provider cost", async () => {
  let request: LLMCompletionRequest | undefined;
  const stage = makeStoryStage({ name: "story", version: "1", text: "Only world events" });
  const result = await stage.run({ transcript: "[00:01] Speaker 0: I hand the ring to Mira", roster: [{ name: "Tobin", description: "warrior" }], location: "Greywater", previous: { ...story, events: [] }, language: "ru", model: "google/gemini-3.1-flash-lite" }, {
    llm: { async complete(req) { request = req; req.onUsage?.({ model: req.model!, costUsd: 0.001 }); return JSON.stringify(story); } },
    resolveModel: () => undefined, logger: () => undefined, now: () => new Date(),
  });
  assert.equal(result.output.events[0].confidence, "medium");
  assert.equal(result.costUsd, 0.001);
  assert.match(request!.user, /I hand the ring to Mira/);
  assert.match(request!.user, /PREVIOUS CHUNK STORY/);
  assert.ok(request!.jsonSchema);
  assert.equal(stage.pipeline, "chunk");
});

test("story schema rejects invented confidence but allows more than ten events (no hard cap at 10 anymore)", () => {
  assert.equal(StoryLogSchema.safeParse({ ...story, events: [{ ...story.events[0], confidence: "certain" }] }).success, false);
  const elevenEvents = StoryLogSchema.safeParse({ ...story, events: Array(11).fill(story.events[0]) });
  assert.equal(elevenEvents.success, true, "the 11th event used to be dropped by the old max(10) cap, now it is not");
  assert.equal(elevenEvents.success && elevenEvents.data.events.length, 11);
});

test("story schema still caps events at a high ceiling (30) to bound a single malformed response", () => {
  assert.equal(StoryLogSchema.safeParse({ ...story, events: Array(31).fill(story.events[0]) }).success, false);
});

test("story schema accepts present and defaults it to undefined when the model/old saved row omits it (back-compat)", () => {
  const withPresent = StoryLogSchema.safeParse({ ...story, present: ["Tobin", "Mira"] });
  assert.equal(withPresent.success, true);
  assert.deepEqual(withPresent.success && withPresent.data.present, ["Tobin", "Mira"]);
  const withoutPresent = StoryLogSchema.safeParse(story);
  assert.equal(withoutPresent.success, true);
  assert.equal(withoutPresent.success && withoutPresent.data.present, undefined);
});

test("story stage coerces an out-of-vocabulary new_entities.type instead of throwing", async () => {
  const rawWithBadType = JSON.stringify({ ...story, new_entities: [{ name: "Skyward Keep", type: "city", note: "a fortress" }] });
  const stage = makeStoryStage({ name: "story", version: "1", text: "Only world events" });
  const result = await stage.run({ transcript: "t", roster: [], location: "", language: "en", model: "m" }, {
    llm: { async complete() { return rawWithBadType; } },
    resolveModel: () => undefined, logger: () => undefined, now: () => new Date(),
  });
  assert.equal(result.output.new_entities[0].type, "event");
  assert.match(result.output.new_entities[0].note, /\[city\] a fortress/);
});

test("§2: a low-confidence speaker->character guess is nulled out, not carried through as a named character", async () => {
  const rawWithLowGuess = JSON.stringify({ ...story, speakers: [{ speaker: "Speaker 0", character: "Tobin", confidence: "low" }] });
  const stage = makeStoryStage({ name: "story", version: "1", text: "Only world events" });
  const result = await stage.run({ transcript: "t", roster: [], location: "", language: "en", model: "m" }, {
    llm: { async complete() { return rawWithLowGuess; } },
    resolveModel: () => undefined, logger: () => undefined, now: () => new Date(),
  });
  assert.equal(result.output.speakers[0].character, null);
  assert.equal(result.output.speakers[0].confidence, "low");
});

test("a medium/high confidence speaker guess is left untouched", async () => {
  const stage = makeStoryStage({ name: "story", version: "1", text: "Only world events" });
  const result = await stage.run({ transcript: "t", roster: [], location: "", language: "en", model: "m" }, {
    llm: { async complete() { return JSON.stringify(story); } },
    resolveModel: () => undefined, logger: () => undefined, now: () => new Date(),
  });
  assert.equal(result.output.speakers[0].character, "Tobin");
});

test("§1: the story request's maxTokens is the measured STORY_MAX_TOKENS constant, not a bare literal that drifts silently from the schema's 30-event ceiling", async () => {
  let request: LLMCompletionRequest | undefined;
  const stage = makeStoryStage({ name: "story", version: "1", text: "Only world events" });
  await stage.run({ transcript: "t", roster: [], location: "", language: "en", model: "m" }, {
    llm: { async complete(req) { request = req; return JSON.stringify(story); } },
    resolveModel: () => undefined, logger: () => undefined, now: () => new Date(),
  });
  assert.equal(request!.maxTokens, STORY_MAX_TOKENS);
  assert.ok(STORY_MAX_TOKENS > 1800, "must be raised from the old pre-v3 1800 cap sized for 10 events, not 30");
});

test("§3: finish_reason='length' rides the stage's own output as defaultedFieldCount/defaultedFields/truncated, visible on stage_results without a side channel", async () => {
  const stage = makeStoryStage({ name: "story", version: "1", text: "Only world events" });
  const result = await stage.run({ transcript: "t", roster: [], location: "", language: "en", model: "m" }, {
    llm: { async complete(req) { req.onUsage?.({ model: req.model!, costUsd: 0, finishReason: "length" }); return JSON.stringify(story); } },
    resolveModel: () => undefined, logger: () => undefined, now: () => new Date(),
  });
  assert.equal(result.output.truncated, true);
  assert.equal(result.output.defaultedFieldCount, 1);
  assert.deepEqual(result.output.defaultedFields, ["(truncated response)"]);
});

test("§3: a clean finish_reason ('stop') leaves defaultedFieldCount/defaultedFields/truncated unset on the stage output — matches the pre-existing clean-response shape", async () => {
  const stage = makeStoryStage({ name: "story", version: "1", text: "Only world events" });
  const result = await stage.run({ transcript: "t", roster: [], location: "", language: "en", model: "m" }, {
    llm: { async complete(req) { req.onUsage?.({ model: req.model!, costUsd: 0, finishReason: "stop" }); return JSON.stringify(story); } },
    resolveModel: () => undefined, logger: () => undefined, now: () => new Date(),
  });
  assert.equal(result.output.truncated, undefined);
  assert.equal(result.output.defaultedFieldCount, undefined);
  assert.equal(result.output.defaultedFields, undefined);
});
