// Intentional Cyrillic: the bridging line for uncaptioned chunks is Russian (see NO_CAPTION_BRIDGE in script-source.ts), so two assertions match it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { StubCaptionNarrationScriptSource, shrinkToFitCap } from "./script-source.js";

test("concatenates captions in order and maps one segment per imaged chunk", async () => {
  const source = new StubCaptionNarrationScriptSource();
  const result = await source.build({
    chunks: [
      { chunkId: "c1", caption: "First.", imagePath: "/a.png" },
      { chunkId: "c2", caption: "Second.", imagePath: "/b.png" },
    ],
    language: "ru",
    maxScriptChars: 4000,
  });
  assert.equal(result.script, "First. Second.");
  assert.equal(result.segments.length, 2);
  assert.deepEqual(result.segments.map((s) => s.chunkId), ["c1", "c2"]);
});

test("chunks with no image are excluded; missing captions use the bridging line", async () => {
  const source = new StubCaptionNarrationScriptSource();
  const result = await source.build({
    chunks: [
      { chunkId: "c1", caption: "First.", imagePath: "/a.png" },
      { chunkId: "c2", caption: undefined, imagePath: "/b.png" }, // missing caption, still has image
      { chunkId: "c3", caption: "Skipped chunk with no image", imagePath: undefined },
    ],
    language: "ru",
    maxScriptChars: 4000,
  });
  assert.equal(result.segments.length, 2, "the no-image chunk is dropped, never a picture the players saw skipped");
  assert.match(result.segments[1].text, /случилось дальше/);
});

test("unknown language falls back to the Russian bridge line", async () => {
  const source = new StubCaptionNarrationScriptSource();
  const result = await source.build({
    chunks: [{ chunkId: "c1", caption: undefined, imagePath: "/a.png" }],
    language: "en",
    maxScriptChars: 4000,
  });
  assert.match(result.segments[0].text, /случилось дальше/);
});

test("shrinkToFitCap leaves a script under the cap untouched", () => {
  const segments = [{ chunkId: "c1", text: "short", imagePath: "/a.png" }];
  assert.deepEqual(shrinkToFitCap(segments, 4000), segments);
});

test("shrinkToFitCap proportionally truncates every segment while preserving one segment per image", () => {
  const segments = [
    { chunkId: "c1", text: "a".repeat(3000), imagePath: "/a.png" },
    { chunkId: "c2", text: "b".repeat(3000), imagePath: "/b.png" },
  ];
  const shrunk = shrinkToFitCap(segments, 1000);
  assert.equal(shrunk.length, 2, "never drops a segment/image");
  const total = shrunk.reduce((sum, s) => sum + s.text.length, 0) + 1; // + joining space
  assert.ok(total <= 1000, `total ${total} should fit the 1000-char cap`);
  assert.equal(shrunk[0].chunkId, "c1");
  assert.equal(shrunk[1].chunkId, "c2");
});
