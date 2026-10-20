import type { LLMProvider } from "../llm/provider.js";
import { zodToStrictJsonSchema } from "../llm/json-schema.js";
import { extractJsonObject } from "../llm/scene-state.js";
import { CardExtractionOutputSchema, CardExtractionStrictSchema } from "./schema.js";
import type { EntityCard } from "./types.js";
import type { NewCard, NewQuote } from "./card-manager.js";
import { loadPromptFile, type PromptFile } from "../llm/prompts.js";
import type { StoryLog } from "../pipelines/chunk/story.stage.js";

const JSON_SCHEMA = { name: "entity_cards", schema: zodToStrictJsonSchema(CardExtractionStrictSchema) };

let cachedPrompt: PromptFile | undefined;
export function getCardPrompt(): PromptFile {
  if (!cachedPrompt) cachedPrompt = loadPromptFile("entity-cards");
  return cachedPrompt;
}

/** Per-chunk input: same story-stage output the fact graph's map step reads (shared input is fine, shared code/state is not). */
export interface ChunkCardInput {
  chunkId: string;
  story?: StoryLog;
  summary: string;
}

function renderRoster(cards: EntityCard[]): string {
  if (!cards.length) return "(empty — this campaign has no cards yet)";
  return cards.map((c) => `- id=${c.id} [${c.type}] ${c.name}${c.aliases.length ? ` (aka ${c.aliases.join(", ")})` : ""}: ${c.description}`).join("\n");
}

function renderChunk(c: ChunkCardInput): string {
  if (!c.story) return `(segment ${c.chunkId}) ${c.summary}`;
  const events = c.story.events.map((e) => `- ${e.who.join(", ")}: ${e.action}${e.target ? ` -> ${e.target}` : ""}${e.evidence?.quote ? ` ["${e.evidence.quote}"]` : ""}`).join("\n") || "(no events)";
  const entities = c.story.new_entities.map((e) => `- [${e.type}] ${e.name}: ${e.note}`).join("\n") || "(none)";
  return `SEGMENT ${c.chunkId}:\nEVENTS:\n${events}\nNEW ENTITIES:\n${entities}${c.story.present?.length ? `\nPRESENT: ${c.story.present.join(", ")}` : ""}`;
}

/**
 * Single LLM call per session covering every chunk's story output at once — unlike the fact
 * graph's per-chunk map step, a card needs the WHOLE session's events to write one coherent
 * description rather than per-chunk proposals a separate reduce step then merges, and v1 session
 * sizes (a few dozen chunks) comfortably fit one context window. Revisit with a map/reduce split
 * (same CHUNKS_PER_REDUCE_BATCH pattern as facts/extraction.ts) if a real session overflows it.
 */
export async function extractSessionCards(
  llm: LLMProvider,
  existingCards: EntityCard[],
  chunks: ChunkCardInput[],
  sessionId: string,
  language: string,
  model: string | undefined,
  onUsage?: (info: { model: string; costUsd: number | null }) => void | Promise<void>,
): Promise<{ cards: NewCard[]; quotes: NewQuote[] }> {
  if (!chunks.length) return { cards: [], quotes: [] };
  const prompt = getCardPrompt();
  const user = `SEGMENT LANGUAGE: ${language}\n\nEXISTING CARD ROSTER:\n${renderRoster(existingCards)}\n\nTHIS SESSION'S SEGMENTS:\n${chunks.map(renderChunk).join("\n\n")}\n\nWrite/update cards and respond with the JSON object described in your instructions.`;

  let pendingCost: void | Promise<void> = undefined;
  const raw = await llm.complete({
    system: prompt.text,
    user,
    model,
    jsonMode: true,
    jsonSchema: JSON_SCHEMA,
    temperature: 0.2,
    reasoningEffort: "minimal",
    maxTokens: 8000,
    onUsage: (info) => { pendingCost = onUsage?.(info); },
  });
  // Awaited before parsing/returning — a fire-and-forget onUsage here raced
  // the exact "pool.end() right after" bug runner.ts was fixed for: the
  // caller (extractSessionCardsForSession) is itself fire-and-forget from a
  // short-lived job, so the insert must finish before this promise resolves.
  await pendingCost;
  const parsed = CardExtractionOutputSchema.parse(extractJsonObject(raw, "Entity cards"));

  const cards: NewCard[] = parsed.cards.map((c) => ({
    tempName: c.tempName,
    matchedCardId: c.matchedCardId ?? undefined,
    type: c.type,
    name: c.name || c.tempName,
    aliases: c.aliases,
    description: c.description,
    confidence: c.confidence,
    links: c.links.map((l) => ({ targetTempName: l.targetTempName, label: l.label })),
  }));
  const quotes: NewQuote[] = parsed.quotes.map((q) => ({
    cardTempName: q.cardTempName,
    text: q.text,
    sessionId,
    chunkId: q.chunkId || undefined,
    timecode: q.timecode ?? null,
  }));
  return { cards, quotes };
}
