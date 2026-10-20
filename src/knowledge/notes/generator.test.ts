import { test } from "node:test";
import assert from "node:assert/strict";
import { extractSessionNotes, type ExtractionModels, type ExtractNotesInput } from "./generator.js";
import type { LLMProvider, LLMCompletionRequest } from "../../llm/provider.js";
import type { ChunkTranscript } from "./overlap.js";

function makeFakeChunk(index: number, text: string): ChunkTranscript {
  return {
    index,
    removedChars: 0,
    lines: [{ ts: "00:00", speaker: "1", text }],
  };
}

test("extractSessionNotes: extracts entities, relations, threads, and verifies quotes", async () => {
  const chunks = [
    makeFakeChunk(1, "Мастер: Король Эльдрин просит отряд найти потерянный амулет рассвета в башне теней."),
    makeFakeChunk(2, "В башне теней отряд встречает гоблина Сникса, который крадёт амулет."),
  ];

  const call1Response = JSON.stringify({
    entities: [
      {
        name: "Король Эльдрин",
        type: "character",
        role: "npc",
        aliases: ["Эльдрин"],
        description: "Правитель королевства, выдавший задание найти амулет.",
        status: "жив",
        known: false,
        quotes: [{ chunk: 1, text: "Король Эльдрин просит отряд найти потерянный амулет" }],
      },
      {
        name: "Амулет рассвета",
        type: "item",
        role: "none",
        aliases: ["амулет"],
        description: "Древняя реликвия света.",
        status: "украден гоблином",
        known: false,
        quotes: [{ chunk: 1, text: "потерянный амулет рассвета в башне теней" }],
      },
      {
        name: "Сникс",
        type: "character",
        role: "npc",
        aliases: ["гоблин"],
        description: "Хитрый гоблин-вор.",
        status: "жив",
        known: false,
        quotes: [
          // Valid quote
          { chunk: 2, text: "гоблина Сникса который крадет амулет" },
          // Invented quote that should be dropped
          { chunk: 2, text: "Сникс выпивает зелье невидимости и исчезает" },
        ],
      },
      {
        name: "Призрак башни",
        type: "monster",
        role: "none",
        aliases: [],
        description: "Опасное привидение.",
        status: "неизвестно",
        known: false,
        // Only an invalid quote -> becomes unsupported=true
        quotes: [{ chunk: 2, text: "Призрак нападает из темноты" }],
      },
    ],
  });

  const call2Response = JSON.stringify({
    relations: [
      {
        from: "Сникс",
        to: "Амулет рассвета",
        label: "украл",
        type_hint: "owns",
        when: "now",
        certainty: "high",
        quote: { chunk: 2, text: "гоблина Сникса, который крадёт амулет" },
      },
    ],
    threads: [
      {
        title: "Поиски амулета рассвета",
        status: "open",
        description: "Найти и вернуть реликвию королю.",
        given_by: "Король Эльдрин",
        involved: ["Сникс", "Король Эльдрин"],
        quote: { chunk: 1, text: "найти потерянный амулет рассвета" },
      },
    ],
    route: [
      {
        place: "Башня теней",
        parent: "",
        chunk_from: 1,
        chunk_to: 2,
        what_happened: "Отряд проник в башню и столкнулся со Сниксом.",
        quote: { chunk: 2, text: "В башне теней отряд встречает гоблина" },
      },
    ],
  });

  let callCount = 0;
  const fakeLlm: LLMProvider = {
    async complete(req: LLMCompletionRequest) {
      callCount++;
      req.onUsage?.({ model: req.model!, costUsd: 0.01, finishReason: "stop" });
      if (callCount === 1) return call1Response;
      return call2Response;
    },
  };

  const models: ExtractionModels = {
    primary: "fake/primary-model",
    fallback: "fake/fallback-model",
  };

  const input: ExtractNotesInput = {
    campaignId: "test-campaign",
    sessionId: "session-01",
    chunks,
    roster: [{ name: "Варис", playerName: "Иван" }],
  };

  const result = await extractSessionNotes(fakeLlm, models, input);

  assert.equal(result.model, "fake/primary-model");
  assert.equal(result.data.entities.length, 4);

  // Check quotes and unsupported flags
  const eld = result.data.entities.find((e) => e.name === "Король Эльдрин")!;
  assert.equal(eld.quotes.length, 1);
  assert.equal(eld.unsupported, false);

  const snix = result.data.entities.find((e) => e.name === "Сникс")!;
  assert.equal(snix.quotes.length, 1, "Only the verbatim quote should survive");
  assert.equal(snix.unsupported, false);

  const ghost = result.data.entities.find((e) => e.name === "Призрак башни")!;
  assert.equal(ghost.quotes.length, 0);
  assert.equal(ghost.unsupported, true, "Claim without surviving quotes must be marked unsupported");

  // Metrics
  assert.ok(result.metrics.quotesDropped > 0, "Dropped quotes should be counted in metrics");
  assert.equal(result.metrics.quotesTotal >= 5, true);
  assert.equal(result.costUsd, 0.02);
});

test("extractSessionNotes: triggers fallback model on invalid JSON / provider error after 1 retry", async () => {
  const chunks = [makeFakeChunk(1, "Герои исследуют пещеру дракона.")];

  let primaryAttempts = 0;
  let fallbackAttempts = 0;

  const validResponse = JSON.stringify({
    entities: [
      {
        name: "Дракон",
        type: "monster",
        role: "none",
        aliases: [],
        description: "Красный дракон.",
        status: "спит",
        known: false,
        quotes: [{ chunk: 1, text: "пещеру дракона" }],
      },
    ],
    relations: [],
    threads: [],
    route: [],
  });

  const fakeLlm: LLMProvider = {
    async complete(req: LLMCompletionRequest) {
      if (req.model === "fake/primary-model") {
        primaryAttempts++;
        req.onUsage?.({ model: req.model!, costUsd: 0.005 });
        // Return broken non-JSON
        return "This is not JSON at all";
      }
      if (req.model === "fake/fallback-model") {
        fallbackAttempts++;
        req.onUsage?.({ model: req.model!, costUsd: 0.005, finishReason: "stop" });
        return validResponse;
      }
      throw new Error(`Unexpected model: ${req.model}`);
    },
  };

  const models: ExtractionModels = {
    primary: "fake/primary-model",
    fallback: "fake/fallback-model",
  };

  const input: ExtractNotesInput = {
    campaignId: "test-campaign",
    sessionId: "session-01",
    chunks,
    roster: [],
  };

  const result = await extractSessionNotes(fakeLlm, models, input);

  assert.equal(primaryAttempts, 4, "Primary model should be attempted twice per call (1 initial + 1 retry each for call 1 and call 2)");
  assert.equal(fallbackAttempts, 2, "Fallback model should be called once for each call");
  assert.equal(result.model, "fake/fallback-model");
  assert.equal(result.metrics.fallbackUsed, true);
  assert.equal(result.data.entities.length, 1);
});

test("extractSessionNotes: throws error on response truncation (finish_reason=length)", async () => {
  const chunks = [makeFakeChunk(1, "Герои исследуют пещеру дракона.")];

  const fakeLlm: LLMProvider = {
    async complete(req: LLMCompletionRequest) {
      req.onUsage?.({ model: req.model!, costUsd: 0.005, finishReason: "length" });
      return JSON.stringify({ entities: [] });
    },
  };

  const models: ExtractionModels = {
    primary: "fake/primary-model",
    fallback: "fake/fallback-model",
  };

  const input: ExtractNotesInput = {
    campaignId: "test-campaign",
    sessionId: "session-01",
    chunks,
    roster: [],
  };

  await assert.rejects(
    () => extractSessionNotes(fakeLlm, models, input),
    /truncated \(finish_reason=length\)/,
  );
});
