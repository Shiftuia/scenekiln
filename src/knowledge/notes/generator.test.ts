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
    makeFakeChunk(1, "GM: Old Harl asks the party to find the lost lantern of dawn in the Sunken Mill."),
    makeFakeChunk(2, "In the Sunken Mill the party meets the goblin Snix, who steals the lantern."),
  ];

  const call1Response = JSON.stringify({
    entities: [
      {
        name: "Old Harl",
        type: "character",
        role: "npc",
        aliases: ["Harl"],
        description: "Local elder who gave the quest to find the lantern.",
        status: "alive",
        known: false,
        quotes: [{ chunk: 1, text: "Old Harl asks the party to find the lost lantern" }],
      },
      {
        name: "Lantern of Dawn",
        type: "item",
        role: "none",
        aliases: ["lantern"],
        description: "Ancient relic of light.",
        status: "stolen by a goblin",
        known: false,
        quotes: [{ chunk: 1, text: "the lost lantern of dawn in the Sunken Mill" }],
      },
      {
        name: "Snix",
        type: "character",
        role: "npc",
        aliases: ["goblin"],
        description: "Cunning goblin thief.",
        status: "alive",
        known: false,
        quotes: [
          // Valid quote
          { chunk: 2, text: "the goblin Snix who steals the lantern" },
          // Invented quote that should be dropped
          { chunk: 2, text: "Snix drinks a potion of invisibility and vanishes" },
        ],
      },
      {
        name: "Phantom of the Mill",
        type: "monster",
        role: "none",
        aliases: [],
        description: "Dangerous ghost.",
        status: "unknown",
        known: false,
        // Only an invalid quote -> becomes unsupported=true
        quotes: [{ chunk: 2, text: "A phantom attacks from the dark" }],
      },
    ],
  });

  const call2Response = JSON.stringify({
    relations: [
      {
        from: "Snix",
        to: "Lantern of Dawn",
        label: "stole",
        type_hint: "owns",
        when: "now",
        certainty: "high",
        quote: { chunk: 2, text: "the goblin Snix, who steals the lantern" },
      },
    ],
    threads: [
      {
        title: "Search for the Lantern of Dawn",
        status: "open",
        description: "Find the relic and return it to Old Harl.",
        given_by: "Old Harl",
        involved: ["Snix", "Old Harl"],
        quote: { chunk: 1, text: "find the lost lantern of dawn" },
      },
    ],
    route: [
      {
        place: "The Sunken Mill",
        parent: "",
        chunk_from: 1,
        chunk_to: 2,
        what_happened: "The party entered the mill and ran into Snix.",
        quote: { chunk: 2, text: "In the Sunken Mill the party meets the goblin" },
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
    roster: [{ name: "Mira Thornfield", playerName: "Alex" }],
  };

  const result = await extractSessionNotes(fakeLlm, models, input);

  assert.equal(result.model, "fake/primary-model");
  assert.equal(result.data.entities.length, 4);

  // Check quotes and unsupported flags
  const eld = result.data.entities.find((e) => e.name === "Old Harl")!;
  assert.equal(eld.quotes.length, 1);
  assert.equal(eld.unsupported, false);

  const snix = result.data.entities.find((e) => e.name === "Snix")!;
  assert.equal(snix.quotes.length, 1, "Only the verbatim quote should survive");
  assert.equal(snix.unsupported, false);

  const ghost = result.data.entities.find((e) => e.name === "Phantom of the Mill")!;
  assert.equal(ghost.quotes.length, 0);
  assert.equal(ghost.unsupported, true, "Claim without surviving quotes must be marked unsupported");

  // Metrics
  assert.ok(result.metrics.quotesDropped > 0, "Dropped quotes should be counted in metrics");
  assert.equal(result.metrics.quotesTotal >= 5, true);
  assert.equal(result.costUsd, 0.02);
});

test("extractSessionNotes: triggers fallback model on invalid JSON / provider error after 1 retry", async () => {
  const chunks = [makeFakeChunk(1, "The heroes explore the dragon's cave.")];

  let primaryAttempts = 0;
  let fallbackAttempts = 0;

  const validResponse = JSON.stringify({
    entities: [
      {
        name: "Dragon",
        type: "monster",
        role: "none",
        aliases: [],
        description: "Red dragon.",
        status: "asleep",
        known: false,
        quotes: [{ chunk: 1, text: "the dragon's cave" }],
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
  const chunks = [makeFakeChunk(1, "The heroes explore the dragon's cave.")];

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
