import type { LLMProvider, LLMCompletionRequest } from "../../llm/provider.js";
import {
  ENTITY_SYSTEM,
  RELATIONS_SYSTEM,
  LABEL_SESSION,
  LABEL_ROSTER,
  LABEL_KNOWN,
  LABEL_TRANSCRIPT,
  LABEL_ENTITY_LIST,
} from "./prompts.js";
import {
  ENTITY_SCHEMA,
  RELATIONS_SCHEMA,
  type Call1Output,
  type Call2Output,
  type EntityItem,
  type RelationItem,
  type ThreadItem,
  type RouteItem,
  type QuoteData,
  type SessionNotesData,
} from "./schema.js";
import { renderTranscript, renderRoster, renderKnownEntities } from "./render.js";
import type { ChunkTranscript } from "./overlap.js";
import { verifyQuoteInHaystack, normQuote } from "./verification.js";

export interface ExtractionModels {
  primary: string;
  fallback: string;
}

export interface ExtractNotesInput {
  campaignId: string;
  sessionId: string;
  chunks: ChunkTranscript[];
  roster: { name: string; playerName?: string; description?: string }[];
  priorEntities?: EntityItem[];
  priorThreads?: ThreadItem[];
  priorRelations?: RelationItem[];
  onUsage?: (info: { model: string; costUsd: number; succeeded: boolean }) => Promise<void> | void;
}

export interface QuoteMetrics {
  quotesTotal: number;
  quotesDropped: number;
}

export interface ExtractNotesResult {
  data: SessionNotesData;
  rawJson: { call1: unknown; call2: unknown };
  metrics: QuoteMetrics & { removedChars: number; model: string; fallbackUsed: boolean };
  model: string;
  costUsd: number;
}

function parseJsonSafe<T>(content: string): T {
  const s = content.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  try {
    return JSON.parse(s) as T;
  } catch {
    const a = s.indexOf("{");
    const b = s.lastIndexOf("}");
    if (a >= 0 && b > a) {
      return JSON.parse(s.slice(a, b + 1)) as T;
    }
    throw new Error(`Failed to parse JSON response: ${s.slice(0, 200)}`);
  }
}

async function callLlmWithFallback<T>(
  llm: LLMProvider,
  models: ExtractionModels,
  makeRequest: (model: string) => LLMCompletionRequest,
  stepName: string,
): Promise<{ parsed: T; costUsd: number; model: string; fallbackUsed: boolean }> {
  let totalCost = 0;
  const tryCall = async (model: string): Promise<T> => {
    let callCost = 0;
    let finishReason: string | undefined;
    const req = makeRequest(model);
    const origOnUsage = req.onUsage;
    req.onUsage = (info) => {
      origOnUsage?.(info);
      if (info.costUsd) callCost += info.costUsd;
      if (info.finishReason) finishReason = info.finishReason;
    };

    const content = await llm.complete(req);
    totalCost += callCost;

    if (finishReason === "length") {
      throw new Error(`${stepName} model output was truncated (finish_reason=length)`);
    }
    return parseJsonSafe<T>(content);
  };

  // Attempt primary model (1 initial attempt + 1 retry = 2 attempts total)
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const parsed = await tryCall(models.primary);
      return { parsed, costUsd: totalCost, model: models.primary, fallbackUsed: false };
    } catch (err) {
      lastErr = err;
      if (attempt < 2) {
        // Wait briefly before 1 retry on primary
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  }

  // Fallback model after 1 retry failed
  console.warn(`[session-notes] ${stepName} failed on primary model ${models.primary} (${(lastErr as Error)?.message}), falling back to ${models.fallback}`);
  try {
    const parsed = await tryCall(models.fallback);
    return { parsed, costUsd: totalCost, model: models.fallback, fallbackUsed: true };
  } catch (fallbackErr) {
    throw new Error(`${stepName} failed on fallback model ${models.fallback}: ${(fallbackErr as Error)?.message} (primary error: ${(lastErr as Error)?.message})`);
  }
}

export async function extractSessionNotes(
  llm: LLMProvider,
  models: ExtractionModels,
  input: ExtractNotesInput,
): Promise<ExtractNotesResult> {
  const haystack = new Map<number, string>();
  let totalRemovedChars = 0;
  for (const c of input.chunks) {
    totalRemovedChars += c.removedChars;
    haystack.set(c.index, normQuote(c.lines.map((l) => l.text).join(" ")));
  }

  const transcriptText = renderTranscript(input.chunks);
  const rosterText = renderRoster(input.roster);
  const knownText = renderKnownEntities(input.priorEntities ?? [], input.priorThreads ?? [], input.priorRelations ?? []);

  const header = `${LABEL_SESSION}: ${input.sessionId}, ${input.chunks.length} chunks.\n\n${LABEL_ROSTER}:\n${rosterText}\n\n${LABEL_KNOWN}:\n${knownText}\n\n${LABEL_TRANSCRIPT}:\n${transcriptText}`;

  // Call 1: Entities
  const call1Result = await callLlmWithFallback<Call1Output>(
    llm,
    models,
    (model) => ({
      model,
      system: ENTITY_SYSTEM,
      user: header,
      jsonSchema: { name: "session_entities", schema: ENTITY_SCHEMA },
      temperature: 0.2,
      reasoningEffort: "low",
    }),
    "Call 1 (entities)",
  );

  if (input.onUsage) {
    await input.onUsage({
      model: call1Result.model,
      costUsd: call1Result.costUsd,
      succeeded: true,
    });
  }

  const rawEntities = call1Result.parsed.entities || [];
  const entityListSummary = rawEntities
    .map((e) => `- [${e.type}] ${e.name}${e.aliases?.length ? ` (aliases: ${e.aliases.join(", ")})` : ""}`)
    .join("\n");

  // Call 2: Relations, threads, route
  const call2Result = await callLlmWithFallback<Call2Output>(
    llm,
    models,
    (model) => ({
      model,
      system: RELATIONS_SYSTEM,
      user: `${header}\n\n${LABEL_ENTITY_LIST} FOR THIS SESSION (step 1):\n${entityListSummary || "(empty)"}`,
      jsonSchema: { name: "session_relations", schema: RELATIONS_SCHEMA },
      temperature: 0.2,
      reasoningEffort: "low",
    }),
    "Call 2 (relations/threads/route)",
  );

  if (input.onUsage) {
    await input.onUsage({
      model: call2Result.model,
      costUsd: call2Result.costUsd,
      succeeded: true,
    });
  }

  // Quote verification
  let quotesTotal = 0;
  let quotesDropped = 0;

  const verifyAndFilterQuotes = (quotes: QuoteData[] | undefined | null): { verified: QuoteData[]; unsupported: boolean } => {
    if (!quotes || quotes.length === 0) {
      return { verified: [], unsupported: true };
    }
    const verified: QuoteData[] = [];
    for (const q of quotes) {
      quotesTotal++;
      const v = verifyQuoteInHaystack(haystack, q);
      if (v.ok) {
        verified.push({ chunk: v.chunk ?? q.chunk, text: q.text });
      } else {
        quotesDropped++;
      }
    }
    return { verified, unsupported: verified.length === 0 };
  };

  const verifySingleQuote = (q: QuoteData | null | undefined): { verified: QuoteData | null; unsupported: boolean } => {
    if (!q) return { verified: null, unsupported: true };
    quotesTotal++;
    const v = verifyQuoteInHaystack(haystack, q);
    if (v.ok) {
      return { verified: { chunk: v.chunk ?? q.chunk, text: q.text }, unsupported: false };
    }
    quotesDropped++;
    return { verified: null, unsupported: true };
  };

  const processedEntities: EntityItem[] = rawEntities.map((e) => {
    const { verified, unsupported } = verifyAndFilterQuotes(e.quotes);
    return {
      ...e,
      aliases: e.aliases ?? [],
      quotes: verified,
      unsupported,
    };
  });

  const processedRelations: RelationItem[] = (call2Result.parsed.relations || []).map((r) => {
    const { verified, unsupported } = verifySingleQuote(r.quote);
    return {
      ...r,
      quote: verified,
      unsupported,
    };
  });

  const processedThreads: ThreadItem[] = (call2Result.parsed.threads || []).map((t) => {
    const { verified, unsupported } = verifySingleQuote(t.quote);
    return {
      ...t,
      involved: t.involved ?? [],
      quote: verified,
      unsupported,
    };
  });

  const processedRoute: RouteItem[] = (call2Result.parsed.route || []).map((rt) => {
    const { verified, unsupported } = verifySingleQuote(rt.quote);
    return {
      ...rt,
      quote: verified,
      unsupported,
    };
  });

  const usedModel = call2Result.fallbackUsed || call1Result.fallbackUsed ? models.fallback : models.primary;
  const totalCostUsd = call1Result.costUsd + call2Result.costUsd;

  return {
    data: {
      entities: processedEntities,
      relations: processedRelations,
      threads: processedThreads,
      route: processedRoute,
    },
    rawJson: {
      call1: call1Result.parsed,
      call2: call2Result.parsed,
    },
    metrics: {
      quotesTotal,
      quotesDropped,
      removedChars: totalRemovedChars,
      model: usedModel,
      fallbackUsed: call1Result.fallbackUsed || call2Result.fallbackUsed,
    },
    model: usedModel,
    costUsd: totalCostUsd,
  };
}
