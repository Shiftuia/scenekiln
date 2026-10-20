import assert from "node:assert/strict";
import { test } from "node:test";
import { buildChunkContext } from "./context.js";
import type { ChunkRecord } from "../../types.js";
import type { StoryLog } from "./story.stage.js";

/** Minimal getChunk()-only stand-in — buildChunkContext only reads that one method off SessionManager. */
function fakeSession(chunks: Record<string, Partial<ChunkRecord>>) {
  return { getChunk: (id: string) => chunks[id] as ChunkRecord | undefined } as never;
}

const ENABLED = { enabled: true, tailChars: 1500 };

test("first chunk of a session gets no context regardless of settings", () => {
  const session = fakeSession({});
  assert.deepEqual(buildChunkContext(session, 0, ENABLED), {});
});

test("disabled setting returns empty context even with a predecessor on record", () => {
  const session = fakeSession({ "chunk-001": { transcript: "hello there" } });
  assert.deepEqual(buildChunkContext(session, 1, { enabled: false, tailChars: 1500 }), {});
});

test("missing predecessor (still processing / failed / never existed) yields empty context, never throws", () => {
  const session = fakeSession({});
  assert.deepEqual(buildChunkContext(session, 3, ENABLED), {});
});

test("predecessor with no transcript yet yields undefined tail but keeps previousStory when present", () => {
  const story = { speakers: [], events: [], new_entities: [], meta_ignored: false } as StoryLog;
  const session = fakeSession({ "chunk-001": { analysis: { story } as never } });
  const ctx = buildChunkContext(session, 1, ENABLED);
  assert.equal(ctx.previousTranscriptTail, undefined);
  assert.equal(ctx.previousStory, story);
});

test("short transcript is returned verbatim, trimmed", () => {
  const session = fakeSession({ "chunk-001": { transcript: "  a short line  " } });
  assert.equal(buildChunkContext(session, 1, ENABLED).previousTranscriptTail, "a short line");
});

test("long transcript is capped and backed off to the nearest line boundary, never mid-word", () => {
  const lines = Array.from({ length: 50 }, (_, i) => `[00:0${i % 10}] Speaker 0: line number ${i} with some words in it`);
  const transcript = lines.join("\n");
  const tail = buildChunkContext(fakeSession({ "chunk-001": { transcript } }), 1, { enabled: true, tailChars: 200 }).previousTranscriptTail!;
  assert.ok(tail.length <= 200);
  assert.ok(transcript.endsWith(tail.split("\n").pop()!));
  assert.equal(tail.startsWith("[00:0"), true, "must start at a line boundary, not mid-word");
});

test("long single-line transcript with no line/sentence boundary in the window falls back to the raw window", () => {
  const transcript = "x".repeat(3000);
  const tail = buildChunkContext(fakeSession({ "chunk-001": { transcript } }), 1, { enabled: true, tailChars: 100 }).previousTranscriptTail!;
  assert.equal(tail.length, 100);
});

test("cap exactly matching the transcript length returns the whole trimmed transcript", () => {
  const transcript = "exactly this length";
  const tail = buildChunkContext(fakeSession({ "chunk-001": { transcript } }), 1, { enabled: true, tailChars: transcript.length }).previousTranscriptTail!;
  assert.equal(tail, transcript);
});
