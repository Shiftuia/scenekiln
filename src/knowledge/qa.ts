import type pg from "pg";
import { config } from "../config.js";
import type { LLMProvider } from "../llm/provider.js";
import type { SpendGate } from "../identity/edition.js";
import { openPaidOperation } from "../billing/paid-operation.js";
import { recordGenerationCost } from "../costs/cost-recorder.js";
import { renderCore } from "./core/render.js";
import { retrieveKnowledge, type RetrievedChunk, type RetrieveOptions } from "./retrieve.js";

export interface KnowledgeQaCitation {
  kind: "record" | "passage";
  id: string;
  session_id: number;
  chunk_index: number | null;
}

export interface KnowledgeQaResult {
  answer: string;
  citations: KnowledgeQaCitation[];
  confidence: "high" | "medium" | "low";
  costUsd?: number | null;
}

export interface AskKnowledgeOptions extends RetrieveOptions {
  spendGate?: SpendGate;
  model?: string;
}

/**
 * Intentional Cyrillic: the app supports Russian-language sessions, so the
 * detector below recognises a Russian question and the not-in-the-record
 * reply is localised to match it. The same Russian string is mirrored in
 * public-src/src/components/knowledge/KnowledgeAskPanel.tsx.
 */
export function isRussianText(text: string): boolean {
  return /[а-яё]/i.test(text);
}

export const NOT_IN_RECORD_EN = "Not in the record";
/** Intentional Cyrillic: Russian "not in the record" reply (see isRussianText). */
export const NOT_IN_RECORD_RU = "В записях этого нет";

export function notInTheRecordAnswer(question: string): string {
  return isRussianText(question) ? NOT_IN_RECORD_RU : NOT_IN_RECORD_EN;
}

/**
 * Block labels shared between QA_SYSTEM_PROMPT and the user prompt built in
 * askKnowledge. Defined once so the two cannot drift apart.
 */
const LABEL_CORE_MATERIAL = "MATERIAL (CAMPAIGN CORE)";
const LABEL_RETRIEVED_RECORDS = "RETRIEVED NOTE RECORDS";
const LABEL_RETRIEVED_PASSAGES = "RETRIEVED TRANSCRIPT PASSAGES";
const LABEL_QUESTION = "QUESTION";
const LABEL_PASSAGE = "Passage";
const LABEL_SESSION = "session";
const LABEL_CHUNK = "chunk";

const QA_ANSWER_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["answer", "citations", "confidence"],
  properties: {
    answer: { type: "string" },
    citations: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["kind", "id", "session_id", "chunk_index"],
        properties: {
          kind: { type: "string", enum: ["record", "passage", "note_record", "transcript"] },
          id: { type: "string" },
          session_id: { type: "integer" },
          chunk_index: { type: ["integer", "null"] },
        },
      },
    },
    confidence: { type: "string", enum: ["high", "medium", "low"] },
  },
};

export const QA_SYSTEM_PROMPT = `You answer a D&D game master's questions about the campaign using ONLY the provided material (the ${LABEL_CORE_MATERIAL} and the retrieved passages). Do not speculate and do not use outside knowledge. Answer in the language of the question.

HARD RULES:
1. Every claim must be strictly supported by the retrieved note records (${LABEL_RETRIEVED_RECORDS}) or transcript fragments (${LABEL_RETRIEVED_PASSAGES}), with the citation given in the citations field.
2. Every citation in the citations field must reference a valid id from the retrieved material: { "kind": "record" | "passage", "id": string, "session_id": number, "chunk_index": number | null }.
3. If the retrieved material contains no facts for the answer or no supporting citation, return answer = "${NOT_IN_RECORD_EN}" (or "${NOT_IN_RECORD_RU}" if the question is in Russian), citations = [] and confidence = "low". Claims without citations are forbidden.
4. Answer briefly and to the point.
5. If the retrieved material contradicts itself (different records give different answers to essentially the same question) or the question requires combining several separately described entities/events into one unambiguous fact (a number, an identity, who exactly) and the material does not state it directly and unambiguously, do NOT pick one variant and present it as established fact. State plainly in the answer that the record is contradictory or does not establish this unambiguously (say what is known separately), and use confidence = "low" or "medium", not "high".`;

export async function askKnowledge(
  pool: pg.Pool,
  llm: LLMProvider,
  campaignId: string,
  question: string,
  options: AskKnowledgeOptions = {},
): Promise<KnowledgeQaResult> {
  // Paid operation reservation & execution (includes retrieval embedding)
  const model = options.model ?? config.knowledgeAnswerModel;
  const paid = await openPaidOperation(
    options.spendGate,
    pool,
    campaignId,
    "knowledge_qa",
    config.knowledgeAnswerReserveUsd,
  );

  return paid.run(async () => {
    // 1. Retrieve hybrid items inside paid.run
    const retrieved = await retrieveKnowledge(pool, campaignId, question, options);
    const totalRetrieved = retrieved.records.length + retrieved.passages.length;

    // Rule: if retrieval is empty, no claim is supported -> immediately return "Not in the record"
    if (totalRetrieved === 0) {
      return {
        answer: notInTheRecordAnswer(question),
        citations: [],
        confidence: "low",
        costUsd: 0,
      };
    }

    // 2. Render core
    const core = await renderCore(pool, campaignId);

    // Map of valid retrieved IDs for citation validation
    const retrievedMap = new Map<string, RetrievedChunk>();
    for (const r of retrieved.records) retrievedMap.set(r.id, r);
    for (const p of retrieved.passages) retrievedMap.set(p.id, p);

    // 3. Format prompt
    const recordsSection = retrieved.records
      .map((r) => `- [ID: ${r.id}] [${LABEL_SESSION} ${r.sessionId}] ${r.text}`)
      .join("\n");

    const passagesSection = retrieved.passages
      .map(
        (p) =>
          `### ${LABEL_PASSAGE} [ID: ${p.id}] (${LABEL_SESSION} ${p.sessionId}, ${LABEL_CHUNK} ${p.chunkIndex ?? 0})\n${p.text}`,
      )
      .join("\n\n");

    const bodyText = `## ${LABEL_RETRIEVED_RECORDS}\n${recordsSection || "(no records)"}\n\n## ${LABEL_RETRIEVED_PASSAGES}\n${passagesSection || "(no passages)"}\n\n${LABEL_QUESTION}:\n${question}`;

    const userContent = [
      {
        type: "text",
        text: `${LABEL_CORE_MATERIAL}:\n${core.markdown}`,
        cache_control: { type: "ephemeral" },
      },
      {
        type: "text",
        text: `\n\n${bodyText}`,
      },
    ];
    const fullUserPrompt = `${LABEL_CORE_MATERIAL}:\n${core.markdown}\n\n${bodyText}`;

    let callCostUsd: number | null = null;
    let completionText = "";

    try {
      completionText = await llm.complete({
        model,
        system: QA_SYSTEM_PROMPT,
        user: fullUserPrompt,
        userContent,
        temperature: 0.2,
        jsonSchema: {
          name: "knowledge_qa_answer",
          schema: QA_ANSWER_SCHEMA,
        },
        onUsage: (info) => {
          callCostUsd = info.costUsd;
        },
      });
    } finally {
      await recordGenerationCost(pool, {
        campaignId,
        callType: "knowledge_qa",
        model,
        costUsd: callCostUsd,
        succeeded: Boolean(completionText),
      });
    }

    // 5. Parse and validate citations
    let parsed: {
      answer?: string;
      citations?: Array<{
        kind?: string;
        id?: string;
        session_id?: number;
        chunk_index?: number | null;
      }>;
      confidence?: "high" | "medium" | "low";
    } = {};

    try {
      parsed = JSON.parse(completionText);
    } catch {
      // Model returned non-JSON, fallback
      return {
        answer: notInTheRecordAnswer(question),
        citations: [],
        confidence: "low",
        costUsd: callCostUsd,
      };
    }

    const candidateCitations = parsed.citations ?? [];
    const validCitations: KnowledgeQaCitation[] = [];

    for (const c of candidateCitations) {
      if (!c.id) continue;
      const item = retrievedMap.get(c.id);
      if (item) {
        validCitations.push({
          kind: item.source === "note_record" ? "record" : "passage",
          id: item.id,
          session_id: item.sessionId,
          chunk_index: item.chunkIndex,
        });
      }
    }

    // Rule: a claim without a citation is not allowed; if there's nothing to support it -> "Not in the record"
    if (validCitations.length === 0) {
      return {
        answer: notInTheRecordAnswer(question),
        citations: [],
        confidence: "low",
        costUsd: callCostUsd,
      };
    }

    return {
      answer: parsed.answer ?? notInTheRecordAnswer(question),
      citations: validCitations,
      confidence: parsed.confidence ?? "high",
      costUsd: callCostUsd,
    };
  });
}
