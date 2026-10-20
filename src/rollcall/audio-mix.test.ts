import { test } from "node:test";
import assert from "node:assert/strict";
import { mixRollcallPrefix, escapeForConcatList } from "./audio-mix.js";

test("mixRollcallPrefix rejects paths containing newlines", async () => {
  await assert.rejects(
    () => mixRollcallPrefix([{ characterId: "c1", audioPath: "/tmp/evil\nfile '/etc/passwd'" }], "/tmp/chunk.mp3"),
    /Invalid path for concat list/i
  );
});

test("escapeForConcatList properly escapes quotes and backslashes without shell quote escaping", () => {
  const pathWithQuote = "/tmp/player's clip.mp3";
  const escaped = escapeForConcatList(pathWithQuote);
  assert.equal(escaped, "/tmp/player\\'s clip.mp3");

  const pathWithBackslash = "/tmp/dir\\file.mp3";
  assert.equal(escapeForConcatList(pathWithBackslash), "/tmp/dir\\\\file.mp3");
});
