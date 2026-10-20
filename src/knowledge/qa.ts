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

export function isRussianText(text: string): boolean {
  return /[а-яё]/i.test(text);
}

export function notInTheRecordAnswer(question: string): string {
  return isRussianText(question) ? "В записях этого нет" : "Not in the record";
}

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

export const QA_SYSTEM_PROMPT = `Ты отвечаешь мастеру D&D на вопросы о кампании, опираясь ТОЛЬКО на предоставленные материалы (ядро кампании и найденные фрагменты). Не додумывай и не используй внешние знания.

ЖЕСТКИЕ ПРАВИЛА:
1. Любое утверждение должно строго подтверждаться приведенными найденными записями заметок или фрагментами транскрипта с указанием цитаты в поле citations.
2. Каждая цитата в поле citations должна ссылаться на действительный id из найденных материалов: { "kind": "record" | "passage", "id": string, "session_id": number, "chunk_index": number | null }.
3. Если в найденных материалах нет фактов для ответа или нет подтверждающей цитаты — верни answer = "Not in the record" (или "В записях этого нет", если вопрос на русском), citations = [] и confidence = "low". Утверждения без цитат запрещены.
4. Отвечай кратко, по существу вопроса.
5. Если найденные материалы противоречат друг другу (разные записи дают разные ответы на один и тот же вопрос по сути) или вопрос требует свести несколько отдельно описанных сущностей/событий в один однозначный факт (число, личность, кто именно), а материалы не называют это напрямую и однозначно — НЕ выбирай один вариант и не выдавай его как установленный факт. Прямо укажи в answer, что запись противоречива или не устанавливает это однозначно (сформулируй, что известно по отдельности), и используй confidence = "low" или "medium", а не "high".`;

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
      .map((r) => `- [ID: ${r.id}] [сессия ${r.sessionId}] ${r.text}`)
      .join("\n");

    const passagesSection = retrieved.passages
      .map(
        (p) =>
          `### Фрагмент [ID: ${p.id}] (сессия ${p.sessionId}, чанк ${p.chunkIndex ?? 0})\n${p.text}`,
      )
      .join("\n\n");

    const bodyText = `## НАЙДЕННЫЕ ЗАПИСИ ЗАМЕТОК\n${recordsSection || "(нет записей)"}\n\n## НАЙДЕННЫЕ ФРАГМЕНТЫ ТРАНСКРИПТА\n${passagesSection || "(нет фрагментов)"}\n\nВОПРОС:\n${question}`;

    const userContent = [
      {
        type: "text",
        text: `МАТЕРИАЛ (ЯДРО КАМПАНИИ):\n${core.markdown}`,
        cache_control: { type: "ephemeral" },
      },
      {
        type: "text",
        text: `\n\n${bodyText}`,
      },
    ];
    const fullUserPrompt = `МАТЕРИАЛ (ЯДРО КАМПАНИИ):\n${core.markdown}\n\n${bodyText}`;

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
