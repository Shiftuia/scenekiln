import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCaptionBeats, buildNarratorUserPrompt, capScriptLength, renderScript, runNarrationPass } from "./narration.js";
import type { LLMProvider, LLMCompletionRequest } from "../llm/provider.js";
import type { ChunkRecord, RecapSegment } from "../types.js";

function chunk(overrides: Partial<ChunkRecord> = {}): ChunkRecord {
  return { id: "c1", index: 0, audioPath: "a.wav", status: "DONE", startedAt: "t", ...overrides };
}

test("buildCaptionBeats keeps every image-bearing chunk in order, with or without a caption", () => {
  const chunks = [
    chunk({ id: "c1", imagePath: "/x/1.png", recapCaption: "Beat one." }),
    chunk({ id: "c2", imagePath: undefined }), // no image: excluded
    chunk({ id: "c3", imagePath: "/x/3.png" }), // image but no caption: kept, uncaptioned
  ];
  const beats = buildCaptionBeats(chunks);
  assert.deepEqual(beats, [
    { chunkId: "c1", imagePath: "/x/1.png", caption: "Beat one." },
    { chunkId: "c3", imagePath: "/x/3.png" },
  ]);
});

test("buildNarratorUserPrompt carries session language, the char cap and every beat id, with a bridging note for uncaptioned beats", () => {
  const beats = [
    { chunkId: "c1", imagePath: "/x/1.png", caption: "Tobin entered the cave." },
    { chunkId: "c2", imagePath: "/x/2.png" },
  ];
  const prompt = buildNarratorUserPrompt(beats, "ru", 105, 4000);
  assert.match(prompt, /SESSION LANGUAGE: ru/);
  assert.match(prompt, /PER-IMAGE LENGTH: aim for roughly 105 characters/);
  assert.match(prompt, /under 4000 characters/);
  assert.match(prompt, /\[id=c1\] Tobin entered the cave\./);
  assert.match(prompt, /\[id=c2\] \(no caption recorded/);
});

function scriptedNarrator(segments: { chunkId: string; text: string }[]): LLMProvider & { requests: LLMCompletionRequest[] } {
  const requests: LLMCompletionRequest[] = [];
  return {
    requests,
    async complete(req) {
      requests.push(req);
      return JSON.stringify({ segments });
    },
  };
}

test("runNarrationPass returns [] with no LLM call for a session with no image beats", async () => {
  const llm = scriptedNarrator([]);
  const segments = await runNarrationPass(llm, [], "ru", 4000);
  assert.deepEqual(segments, []);
  assert.equal(llm.requests.length, 0);
});

test("runNarrationPass returns exactly one segment per beat, in order, with imagePath carried through", async () => {
  const beats = [
    { chunkId: "c1", imagePath: "/x/1.png", caption: "Tobin entered the cave." },
    { chunkId: "c2", imagePath: "/x/2.png", caption: "The battle began." },
  ];
  const llm = scriptedNarrator([
    { chunkId: "c1", text: "Our story begins when Tobin entered the dark cave." },
    { chunkId: "c2", text: "And so, the battle began." },
  ]);
  const segments = await runNarrationPass(llm, beats, "ru", 4000, "narrator-model");
  assert.equal(segments.length, 2);
  assert.equal(segments[0].chunkId, "c1");
  assert.equal(segments[0].imagePath, "/x/1.png");
  assert.equal(segments[1].chunkId, "c2");
  assert.equal(llm.requests[0].model, "narrator-model");
  assert.equal(llm.requests[0].jsonSchema?.name, "recap_narration");
});

test("runNarrationPass never drops a beat: a chunkId missing from the model's output falls back to that beat's own caption", async () => {
  const beats = [
    { chunkId: "c1", imagePath: "/x/1.png", caption: "Tobin entered the cave." },
    { chunkId: "c2", imagePath: "/x/2.png", caption: "The battle began." },
  ];
  // Model only returned one segment (a slip) — the second beat must still surface.
  const llm = scriptedNarrator([{ chunkId: "c1", text: "Our story begins." }]);
  const segments = await runNarrationPass(llm, beats, "ru", 4000);
  assert.equal(segments.length, 2);
  assert.equal(segments[1].chunkId, "c2");
  assert.equal(segments[1].text, "The battle began.");
});

test("runNarrationPass caps each segment to secondsPerImage × the language's chars/second, even when the model overruns", async () => {
  const beats = [{ chunkId: "c1", imagePath: "/x/1.png", caption: "cap" }];
  // ru rate is 14.9 chars/s; 5s budget ≈ 75 chars — model returns much more.
  const longText = "c".repeat(200);
  const llm = scriptedNarrator([{ chunkId: "c1", text: longText }]);
  const segments = await runNarrationPass(llm, beats, "ru", 4000, undefined, 5);
  assert.ok(segments[0].text.length <= 75, `expected <=75 chars, got ${segments[0].text.length}`);
});

test("renderScript joins non-empty segment text with a space", () => {
  const segments: RecapSegment[] = [{ chunkId: "c1", text: "One." }, { chunkId: "c2", text: "" }, { chunkId: "c3", text: "Three." }];
  assert.equal(renderScript(segments), "One. Three.");
});

test("capScriptLength is a no-op under the cap", () => {
  const segments: RecapSegment[] = [{ chunkId: "c1", text: "short" }];
  assert.equal(capScriptLength(segments, 4000), segments);
});

test("capScriptLength trims every segment proportionally, never dropping a chunkId, when the total exceeds the cap", () => {
  const segments: RecapSegment[] = [
    { chunkId: "c1", text: "a".repeat(100) },
    { chunkId: "c2", text: "b".repeat(100) },
  ];
  const capped = capScriptLength(segments, 100);
  assert.equal(capped.length, 2);
  assert.equal(capped[0].chunkId, "c1");
  assert.equal(capped[1].chunkId, "c2");
  const total = renderScript(capped).length;
  assert.ok(total <= 100, `rendered script ${total} should be <= 100`);
  assert.ok(capped.every((s) => s.text.length > 0));
});

test("capScriptLength honors the cap even when there are more image beats than it can give text to", () => {
  const segments: RecapSegment[] = Array.from({ length: 101 }, (_, index) => ({ chunkId: `c${index}`, text: "x" }));
  const capped = capScriptLength(segments, 100);
  assert.equal(capped.length, 101, "every image mapping remains present");
  assert.ok(renderScript(capped).length <= 100);
  assert.equal(capped[0].text, "x");
  assert.equal(capped.at(-1)?.text, "x");
});

test("capScriptLength trims on a word boundary, not mid-word", () => {
  const segments: RecapSegment[] = [{ chunkId: "c1", text: "one two three four five six seven eight nine ten" }];
  const capped = capScriptLength(segments, 20);
  assert.ok(!capped[0].text.endsWith(" "));
  assert.ok("one two three four five six seven eight nine ten".startsWith(capped[0].text));
});
