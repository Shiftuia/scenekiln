import { test } from "node:test";
import assert from "node:assert/strict";
import { knowledgeGraphShouldRun, knowledgeCardsShouldRun, knowledgeNotesShouldRun } from "./knowledge-gates.js";

// Knowledge graph defaults to off (ADR 0003: unset/undefined === disabled, only true === enabled).
// Knowledge cards default to on (undefined === enabled; only an explicit false turns it off).
// Knowledge notes default to off (ADR 0003, K2: unset/undefined === disabled, only true === enabled).
// The 4 combinations below test that each pipeline's run decision is independent of the other.
const COMBINATIONS: [boolean | undefined, boolean | undefined][] = [
  [undefined, undefined],
  [true, false],
  [false, true],
  [false, false],
];

test("knowledgeGraphShouldRun/knowledgeCardsShouldRun: each flag gates only its own pipeline, across all 4 combinations", () => {
  for (const [graph, cards] of COMBINATIONS) {
    const settings = { knowledgeGraphEnabled: graph, knowledgeCardsEnabled: cards };
    assert.equal(knowledgeGraphShouldRun(settings), graph === true, `graph=${graph}`);
    assert.equal(knowledgeCardsShouldRun(settings), cards !== false, `cards=${cards}`);
  }
});

test("knowledgeGraphShouldRun/knowledgeCardsShouldRun: graph defaults to off when absent; cards defaults to on", () => {
  assert.equal(knowledgeGraphShouldRun({ knowledgeGraphEnabled: true }), true);
  assert.equal(knowledgeGraphShouldRun({ knowledgeGraphEnabled: false }), false);
  assert.equal(knowledgeGraphShouldRun({} as { knowledgeGraphEnabled?: boolean }), false);
  assert.equal(knowledgeCardsShouldRun({ knowledgeCardsEnabled: true }), true);
  assert.equal(knowledgeCardsShouldRun({ knowledgeCardsEnabled: false }), false);
  assert.equal(knowledgeCardsShouldRun({} as { knowledgeCardsEnabled?: boolean }), true);
  assert.equal(knowledgeNotesShouldRun({ knowledgeNotesEnabled: true }), true);
  assert.equal(knowledgeNotesShouldRun({ knowledgeNotesEnabled: false }), false);
  assert.equal(knowledgeNotesShouldRun({} as { knowledgeNotesEnabled?: boolean }), false);
});
