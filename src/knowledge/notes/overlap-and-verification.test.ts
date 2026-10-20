import { test } from "node:test";
import assert from "node:assert/strict";
import { dedupeOverlap, levRatio, similar, type Line } from "./overlap.js";
import { verifyQuoteInHaystack, normQuote } from "./verification.js";

test("levRatio and similar: calculates string similarity properly", () => {
  assert.equal(levRatio("hello", "hello"), 1);
  assert.equal(levRatio("", ""), 1);
  assert.equal(levRatio("abc", ""), 0);

  const str1 = "Это длинная реплика мастера подземелий";
  const str2 = "Это длинная реплика мастера подземелий!";
  assert.ok(levRatio(str1, str2) > 0.9);
  assert.ok(similar(str1, str2));
});

test("dedupeOverlap: removes dense verbatim/similar match spans between adjacent chunks", () => {
  const prevLines: Line[] = [
    { ts: "00:01", speaker: "1", text: "Мы входим в тёмный зал древнего храма." },
    { ts: "00:05", speaker: "2", text: "Я зажигаю факел и осматриваю стены." },
    { ts: "00:10", speaker: "1", text: "На стенах видны старинные барельефы с драконами." },
    { ts: "00:15", speaker: "3", text: "Что там на алтаре?" },
  ];

  // curLines repeats lines 2, 3, and 4 (3 matching hits) with minor STT drift
  const curLines: Line[] = [
    { ts: "00:06", speaker: "0", text: "Я зажигаю факел и осматриваю стены." },
    { ts: "00:11", speaker: "1", text: "На стенах видны старинные барельефы с драконами." },
    { ts: "00:16", speaker: "2", text: "Что там на алтаре?" },
    { ts: "00:20", speaker: "1", text: "На алтаре лежит старинный фолиант в серебряном переплёте." },
  ];

  const { kept, removed } = dedupeOverlap(prevLines, curLines);
  assert.ok(removed > 0, "Should have detected and removed overlap characters");
  assert.equal(kept.length, 1, "Only the fresh line should remain");
  assert.equal(kept[0].text, "На алтаре лежит старинный фолиант в серебряном переплёте.");
});

test("dedupeOverlap: returns unchanged lines when there is no overlap", () => {
  const prevLines: Line[] = [
    { ts: "00:01", speaker: "1", text: "Мы подошли к городским воротам." },
  ];
  const curLines: Line[] = [
    { ts: "00:05", speaker: "2", text: "Стражники требуют предъявить подорожную грамоту." },
  ];
  const { kept, removed } = dedupeOverlap(prevLines, curLines);
  assert.equal(removed, 0);
  assert.equal(kept.length, 1);
});

test("verifyQuoteInHaystack: verifies quote with normalization of whitespace, ё/е, quotes, and case", () => {
  const haystack = new Map<number, string>();
  // Chunk 1 text in haystack
  const rawChunk1 = "Гном Торин говорит: «Тёмный лес таит в себе древнее зло, берегитесь!»";
  haystack.set(1, normQuote(rawChunk1));

  // 1. Exact match with punctuation difference and ё -> е
  const q1 = {
    chunk: 1,
    text: "Темный лес таит в себе древнее зло берегитесь",
  };
  const res1 = verifyQuoteInHaystack(haystack, q1);
  assert.equal(res1.ok, true);
  assert.equal(res1.chunk, 1);

  // 2. Extra whitespace and quotation marks in quote
  const q2 = {
    chunk: 1,
    text: '  "Тёмный   лес таит в себе   древнее зло"  ',
  };
  const res2 = verifyQuoteInHaystack(haystack, q2);
  assert.equal(res2.ok, true);
  assert.equal(res2.chunk, 1);

  // 3. Hallucinated / missing quote
  const q3 = {
    chunk: 1,
    text: "Дракон сжёг всю деревню дотла",
  };
  const res3 = verifyQuoteInHaystack(haystack, q3);
  assert.equal(res3.ok, false);
});
