import { test } from "node:test";
import assert from "node:assert/strict";
import { extractSessionCards, type ChunkCardInput } from "./extraction.js";
import type { LLMProvider, LLMCompletionRequest } from "../llm/provider.js";

function fakeLlm(raw: string): LLMProvider {
  return {
    async complete(req: LLMCompletionRequest) {
      req.onUsage?.({ model: "test-model", costUsd: 0.01 });
      return raw;
    },
  };
}

/**
 * item 2: extraction.ts's onUsage was typed `=> void`, so a
 * caller returning a promise from its recordCost callback (as
 * session-cards.ts's recordGenerationCost write does) had that promise
 * silently dropped instead of awaited — the same "pool.end() right after"
 * race runner.ts was fixed for elsewhere. extractSessionCards must await
 * whatever onUsage returns before its own promise resolves.
 */
test("extractSessionCards awaits onUsage's returned promise before resolving, so a caller's cost write is not dropped", async () => {
  const llm = fakeLlm(JSON.stringify({ cards: [], quotes: [] }));
  let settled = false;
  const input: ChunkCardInput[] = [{ chunkId: "chunk-001", summary: "Something happened." }];

  await extractSessionCards(llm, [], input, "s1", "en", undefined, () => {
    return new Promise<void>((resolve) => setTimeout(() => { settled = true; resolve(); }, 30));
  });

  assert.equal(settled, true, "onUsage's promise must have resolved before extractSessionCards itself resolved");
});
