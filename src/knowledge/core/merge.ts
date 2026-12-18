import type pg from "pg";
import type { LLMProvider, LLMCompletionRequest } from "../../llm/provider.js";
import type { SpendGate } from "../../identity/edition.js";
import { config } from "../../config.js";
import { openPaidOperation } from "../../billing/paid-operation.js";
import { recordGenerationCost } from "../../costs/cost-recorder.js";
import { normLine } from "../notes/overlap.js";
import type { EntityItem, ThreadItem } from "../notes/schema.js";
import {
  getActiveCoreEntities,
  getCoreEntity,
  getCoreThreads,
  getCoreThread,
  insertCoreEntity,
  updateCoreEntity,
  linkCoreEntitySource,
  insertCoreThread,
  updateCoreThread,
  linkCoreThreadSource,
} from "./storage.js";
import type { CoreEntity, CoreThread, CoreOperation } from "./types.js";

export interface MergeSessionInput {
  pool: pg.Pool;
  llm: LLMProvider;
  campaignId: string;
  sessionId: number;
  spendGate?: SpendGate;
  model?: string;
}

export interface MergeSessionResult {
  stepAMatchedCount: number;
  stepBOperationsCount: number;
  operationsApplied: number;
}

/**
 * Block labels shared between the system prompt and the user prompt built in
 * mergeSessionIntoCore. Defined once so the two cannot drift apart.
 */
const LABEL_EXISTING_ENTITIES = "EXISTING CARDS (ENTITIES)";
const LABEL_EXISTING_THREADS = "EXISTING PLOT THREADS";
const LABEL_SESSION_ENTITIES = "SESSION ENTITIES (NOT MATCHED BY STEP A)";
const LABEL_SESSION_THREADS = "SESSION PLOT THREADS";

export const CORE_MERGE_SYSTEM_PROMPT = `You are a D&D game master's assistant who updates the campaign core (the list of entities and plot threads) after a session.
Your task is to match the session's entities and plot threads against the existing campaign core cards. The user message has four blocks: ${LABEL_EXISTING_ENTITIES}, ${LABEL_EXISTING_THREADS}, ${LABEL_SESSION_ENTITIES} and ${LABEL_SESSION_THREADS}.

Available operations (output ONLY JSON with an operations array):
1. {"op": "link", "new_id": "<id of the new entity/thread>", "existing_id": "<id of the existing card>"} - merge a new entity or thread into an existing one.
2. {"op": "create", "new_id": "<id of the new entity/thread>"} - create a new card.
3. {"op": "update_summary", "id": "<id of the existing card>", "text": "<short summary>"} - update the summary (NO MORE THAN 3 sentences).
4. {"op": "set_status", "id": "<id of the existing card>", "status": "<status>"} - update the current status.
5. {"op": "close_thread", "id": "<id of the existing thread>"} - close/finish a plot thread (quest, promise, mystery).
6. {"op": "add_alias", "id": "<id of the existing entity>", "alias": "<new name/nickname>"} - add an alternative name.

Rules:
- If a character or location from the session is the same entity as an existing one, use "link", and if it has an alternative name, also "add_alias".
- If a plot thread is finished in the session, call "close_thread".
- Write summaries, statuses and aliases in the language of the session material (do not translate names).
- Keep summaries concise (up to 3 sentences).
- Do not invent unnecessary operations.`;

const CORE_MERGE_SCHEMA = {
  type: "object",
  properties: {
    operations: {
      type: "array",
      items: {
        type: "object",
        properties: {
          op: {
            type: "string",
            enum: ["link", "create", "update_summary", "set_status", "close_thread", "add_alias"],
          },
          new_id: { type: "string" },
          existing_id: { type: "string" },
          id: { type: "string" },
          text: { type: "string" },
          status: { type: "string" },
          alias: { type: "string" },
        },
        required: ["op"],
      },
    },
  },
  required: ["operations"],
};

function clampSentences(text: string, maxSentences = 3): string {
  const trimmed = text.trim();
  const sentences = trimmed.match(/[^.!?]+[.!?]+/g);
  if (sentences && sentences.length > maxSentences) {
    return sentences.slice(0, maxSentences).join(" ").trim();
  }
  return trimmed;
}

function parseJsonSafe(content: string): { operations?: CoreOperation[] } {
  const s = content.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  try {
    return JSON.parse(s);
  } catch {
    const a = s.indexOf("{");
    const b = s.lastIndexOf("}");
    if (a >= 0 && b > a) {
      return JSON.parse(s.slice(a, b + 1));
    }
    return { operations: [] };
  }
}

/**
 * Incrementally merges a completed session's note records into the campaign core.
 */
export async function mergeSessionIntoCore(input: MergeSessionInput): Promise<MergeSessionResult> {
  const { pool, llm, campaignId, sessionId, spendGate } = input;

  // 1. Load session note records
  const recordsRes = await pool.query<{
    id: string;
    kind: string;
    key: string;
    body: unknown;
    unsupported: boolean;
  }>(
    `SELECT id, kind, key, body, unsupported
     FROM note_records
     WHERE campaign_id = $1 AND session_id = $2`,
    [campaignId, sessionId],
  );

  const sessionEntityRecords = recordsRes.rows.filter((r) => r.kind === "entity");
  const sessionThreadRecords = recordsRes.rows.filter((r) => r.kind === "thread");

  if (sessionEntityRecords.length === 0 && sessionThreadRecords.length === 0) {
    return { stepAMatchedCount: 0, stepBOperationsCount: 0, operationsApplied: 0 };
  }

  // 2. Load existing core entities and threads
  const existingEntities = await getActiveCoreEntities(pool, campaignId);
  const existingThreads = await getCoreThreads(pool, campaignId);

  // -------------------------------------------------------------
  // STEP A: Deterministic matching by normalized name / alias / title
  // -------------------------------------------------------------
  const matchedEntityRecordIds = new Set<string>();
  const matchedThreadRecordIds = new Set<string>();
  let stepAMatchedCount = 0;

  for (const rec of sessionEntityRecords) {
    const body = rec.body as EntityItem;
    const normName = normLine(body.name || rec.key);
    const recAliases = (body.aliases || []).map(normLine);

    // Look for exact match in existing entities
    const matched = existingEntities.find((e) => {
      if (normLine(e.canonical_name) === normName) return true;
      if (e.aliases.some((a) => normLine(a) === normName)) return true;
      if (recAliases.length > 0) {
        if (recAliases.includes(normLine(e.canonical_name))) return true;
        if (e.aliases.some((a) => recAliases.includes(normLine(a)))) return true;
      }
      return false;
    });

    if (matched) {
      matchedEntityRecordIds.add(rec.id);
      stepAMatchedCount++;

      // Link source
      await linkCoreEntitySource(pool, matched.id, rec.id);

      // Update last_session_id & counts
      const isNewSessionForCard = matched.last_session_id !== sessionId;
      const newSessionsCount = isNewSessionForCard ? matched.sessions_count + 1 : matched.sessions_count;
      const mentionCountDelta = body.quotes?.length ? body.quotes.length : 1;

      // Merge new aliases if not locked
      const patch: Partial<CoreEntity> = {
        last_session_id: sessionId,
        sessions_count: newSessionsCount,
        mention_count: matched.mention_count + mentionCountDelta,
      };

      if (!matched.locked_fields.includes("role") && body.role) patch.role = body.role;
      if (!matched.locked_fields.includes("aliases") && body.aliases?.length) {
        const combined = Array.from(new Set([...matched.aliases, ...body.aliases]))
          .filter((a) => a !== matched.canonical_name);
        patch.aliases = combined;
      }

      const updated = await updateCoreEntity(pool, matched.id, patch);
      if (updated) {
        Object.assign(matched, updated);
      }
    }
  }

  // Exact thread matching in Step A by title
  for (const rec of sessionThreadRecords) {
    const body = rec.body as ThreadItem;
    const normTitle = normLine(body.title || rec.key);

    const matchedThread = existingThreads.find((t) => normLine(t.title) === normTitle);
    if (matchedThread) {
      matchedThreadRecordIds.add(rec.id);
      await linkCoreThreadSource(pool, matchedThread.id, rec.id);

      const patch: Partial<CoreThread> = {
        last_session_id: sessionId,
      };
      if (!matchedThread.locked_fields.includes("status") && body.status) {
        patch.status = body.status;
        if (body.status === "closed") patch.closed_session_id = sessionId;
      }

      const updated = await updateCoreThread(pool, matchedThread.id, patch);
      if (updated) {
        Object.assign(matchedThread, updated);
      }
    }
  }

  // -------------------------------------------------------------
  // STEP B: LLM operation generation
  // -------------------------------------------------------------
  const unmatchedEntities = sessionEntityRecords.filter((r) => !matchedEntityRecordIds.has(r.id));
  const unmatchedThreads = sessionThreadRecords.filter((r) => !matchedThreadRecordIds.has(r.id));

  let stepBOperationsCount = 0;
  let operationsApplied = 0;

  // Run Step B whenever there are session items
  if (sessionEntityRecords.length > 0 || sessionThreadRecords.length > 0) {
    const coreModel = input.model || config.knowledgeCoreModel;

    // Compact list of existing cards
    const existingCardsSummary = [
      `${LABEL_EXISTING_ENTITIES}:`,
      ...existingEntities.map((e) => {
        const aliases = e.aliases.length > 0 ? ` (aliases: ${e.aliases.join(", ")})` : "";
        return `- [id: ${e.id}] [${e.kind}] ${e.canonical_name}${aliases}: ${e.summary.slice(0, 100)}`;
      }),
      "",
      `${LABEL_EXISTING_THREADS}:`,
      ...existingThreads.map((t) => {
        return `- [id: ${t.id}] [${t.kind}] ${t.title} [${t.status}]: ${t.summary.slice(0, 100)}`;
      }),
    ].join("\n");

    const newItemsSummary = [
      `${LABEL_SESSION_ENTITIES}:`,
      ...unmatchedEntities.map((r) => {
        const b = r.body as EntityItem;
        const aliases = b.aliases?.length ? ` (aliases: ${b.aliases.join(", ")})` : "";
        return `- [new_id: ${r.id}] [${b.type || b.role || "npc"}] ${b.name}${aliases}: ${b.description || ""}`;
      }),
      "",
      `${LABEL_SESSION_THREADS}:`,
      ...sessionThreadRecords.map((r) => {
        const b = r.body as ThreadItem;
        return `- [new_id: ${r.id}] [quest] ${b.title} [${b.status || "open"}]: ${b.description || ""}`;
      }),
    ].join("\n");

    const userPrompt = `${existingCardsSummary}\n\n${newItemsSummary}\n\nOutput the necessary operations (link, create, update_summary, set_status, close_thread, add_alias) as JSON.`;

    const paid = await openPaidOperation(spendGate, pool, campaignId, "campaign_core", config.knowledgeCoreReserveUsd);

    let operations: CoreOperation[] = [];
    try {
      operations = await paid.run(async () => {
        let callCost = 0;
        const req: LLMCompletionRequest = {
          model: coreModel,
          system: CORE_MERGE_SYSTEM_PROMPT,
          user: userPrompt,
          jsonSchema: { name: "core_merge_operations", schema: CORE_MERGE_SCHEMA },
          temperature: 0.2,
          reasoningEffort: "low",
          onUsage: (info) => {
            if (info.costUsd) callCost += info.costUsd;
          },
        };

        const raw = await llm.complete(req);
        await recordGenerationCost(pool, {
          campaignId,
          sessionId,
          callType: "campaign_core",
          model: coreModel,
          costUsd: callCost,
          succeeded: true,
        });

        const parsed = parseJsonSafe(raw);
        return parsed.operations || [];
      });
    } catch (err) {
      console.warn(`[core-merge] LLM merge operation failed for campaign ${campaignId}, session ${sessionId}:`, err);
      operations = [];
    }

    stepBOperationsCount = operations.length;

    // Track which items were handled
    const handledNewItemIds = new Set<string>();

    for (const op of operations) {
      try {
        if (!op || typeof op !== "object" || !op.op) {
          console.warn("[core-merge] skipping malformed operation:", op);
          continue;
        }

        if (op.op === "link") {
          const { new_id, existing_id } = op;
          const entityRec = sessionEntityRecords.find((r) => r.id === new_id);
          const threadRec = sessionThreadRecords.find((r) => r.id === new_id);

          if (entityRec) {
            const existing = await getCoreEntity(pool, campaignId, existing_id);
            if (existing) {
              await linkCoreEntitySource(pool, existing.id, entityRec.id);
              const b = entityRec.body as EntityItem;
              const patch: Partial<CoreEntity> = {
                last_session_id: sessionId,
                sessions_count: existing.last_session_id !== sessionId ? existing.sessions_count + 1 : existing.sessions_count,
                mention_count: existing.mention_count + (b.quotes?.length || 1),
              };
              if (!existing.locked_fields.includes("role") && b.role) patch.role = b.role;
              if (!existing.locked_fields.includes("aliases") && b.aliases?.length) {
                patch.aliases = Array.from(new Set([...existing.aliases, ...b.aliases]));
              }
              await updateCoreEntity(pool, existing.id, patch);
              handledNewItemIds.add(new_id);
              operationsApplied++;
            }
          } else if (threadRec) {
            const existing = await getCoreThread(pool, campaignId, existing_id);
            if (existing) {
              await linkCoreThreadSource(pool, existing.id, threadRec.id);
              const b = threadRec.body as ThreadItem;
              const patch: Partial<CoreThread> = {
                last_session_id: sessionId,
              };
              if (!existing.locked_fields.includes("status") && b.status) {
                patch.status = b.status;
                if (b.status === "closed") patch.closed_session_id = sessionId;
              }
              await updateCoreThread(pool, existing.id, patch);
              handledNewItemIds.add(new_id);
              operationsApplied++;
            }
          } else {
            console.warn(`[core-merge] unknown new_id in link: ${new_id}`);
          }
        } else if (op.op === "create") {
          const { new_id } = op;
          const entityRec = sessionEntityRecords.find((r) => r.id === new_id);
          const threadRec = sessionThreadRecords.find((r) => r.id === new_id);

          if (entityRec) {
            const b = entityRec.body as EntityItem;
            const created = await insertCoreEntity(pool, {
              campaign_id: campaignId,
              kind: b.type || "unknown",
              role: b.role || "none",
              canonical_name: b.name || entityRec.key,
              aliases: b.aliases || [],
              summary: clampSentences(b.description || "", 3),
              current_status: b.status || "",
              first_session_id: sessionId,
              last_session_id: sessionId,
              sessions_count: 1,
              mention_count: b.quotes?.length || 1,
              pinned: false,
            });
            await linkCoreEntitySource(pool, created.id, entityRec.id);
            handledNewItemIds.add(new_id);
            operationsApplied++;
          } else if (threadRec) {
            const b = threadRec.body as ThreadItem;
            const created = await insertCoreThread(pool, {
              campaign_id: campaignId,
              kind: "quest",
              title: b.title || threadRec.key,
              summary: clampSentences(b.description || "", 3),
              status: b.status || "open",
              opened_session_id: sessionId,
              last_session_id: sessionId,
              closed_session_id: b.status === "closed" ? sessionId : null,
              pinned: false,
            });
            await linkCoreThreadSource(pool, created.id, threadRec.id);
            handledNewItemIds.add(new_id);
            operationsApplied++;
          }
        } else if (op.op === "update_summary") {
          const { id, text } = op;
          const cleanText = clampSentences(text || "", 3);
          const entity = await getCoreEntity(pool, campaignId, id);
          if (entity) {
            if (!entity.locked_fields.includes("summary")) {
              await updateCoreEntity(pool, id, { summary: cleanText });
              operationsApplied++;
            }
          } else {
            const thread = await getCoreThread(pool, campaignId, id);
            if (thread) {
              if (!thread.locked_fields.includes("summary")) {
                await updateCoreThread(pool, id, { summary: cleanText });
                operationsApplied++;
              }
            } else {
              console.warn(`[core-merge] update_summary target not found: ${id}`);
            }
          }
        } else if (op.op === "set_status") {
          const { id, status } = op;
          const entity = await getCoreEntity(pool, campaignId, id);
          if (entity) {
            if (!entity.locked_fields.includes("current_status") && !entity.locked_fields.includes("status")) {
              await updateCoreEntity(pool, id, { current_status: status });
              operationsApplied++;
            }
          } else {
            const thread = await getCoreThread(pool, campaignId, id);
            if (thread) {
              if (!thread.locked_fields.includes("status")) {
                await updateCoreThread(pool, id, {
                  status,
                  closed_session_id: status === "closed" ? sessionId : thread.closed_session_id,
                });
                operationsApplied++;
              }
            } else {
              console.warn(`[core-merge] set_status target not found: ${id}`);
            }
          }
        } else if (op.op === "close_thread") {
          const { id } = op;
          const thread = await getCoreThread(pool, campaignId, id);
          if (thread) {
            if (!thread.locked_fields.includes("status")) {
              await updateCoreThread(pool, id, { status: "closed", closed_session_id: sessionId });
              operationsApplied++;
            }
          } else {
            console.warn(`[core-merge] close_thread target not found: ${id}`);
          }
        } else if (op.op === "add_alias") {
          const { id, alias } = op;
          const entity = await getCoreEntity(pool, campaignId, id);
          if (entity) {
            if (!entity.locked_fields.includes("aliases") && alias) {
              const combined = Array.from(new Set([...entity.aliases, alias.trim()])).filter((a) => a !== entity.canonical_name);
              await updateCoreEntity(pool, id, { aliases: combined });
              operationsApplied++;
            }
          } else {
            console.warn(`[core-merge] add_alias target not found: ${id}`);
          }
        } else {
          console.warn("[core-merge] unknown operation:", op);
        }
      } catch (opErr) {
        console.warn("[core-merge] operation execution failed:", opErr);
      }
    }

    // Default fallback: any unmatched entity/thread not handled by operations is created
    for (const rec of unmatchedEntities) {
      if (!handledNewItemIds.has(rec.id)) {
        const b = rec.body as EntityItem;
        const created = await insertCoreEntity(pool, {
          campaign_id: campaignId,
          kind: b.type || "unknown",
          role: b.role || "none",
          canonical_name: b.name || rec.key,
          aliases: b.aliases || [],
          summary: clampSentences(b.description || "", 3),
          current_status: b.status || "",
          first_session_id: sessionId,
          last_session_id: sessionId,
          sessions_count: 1,
          mention_count: b.quotes?.length || 1,
        });
        await linkCoreEntitySource(pool, created.id, rec.id);
        operationsApplied++;
      }
    }

    for (const rec of unmatchedThreads) {
      if (!handledNewItemIds.has(rec.id)) {
        const b = rec.body as ThreadItem;
        const created = await insertCoreThread(pool, {
          campaign_id: campaignId,
          kind: "quest",
          title: b.title || rec.key,
          summary: clampSentences(b.description || "", 3),
          status: b.status || "open",
          opened_session_id: sessionId,
          last_session_id: sessionId,
          closed_session_id: b.status === "closed" ? sessionId : null,
        });
        await linkCoreThreadSource(pool, created.id, rec.id);
        operationsApplied++;
      }
    }
  }

  return {
    stepAMatchedCount,
    stepBOperationsCount,
    operationsApplied,
  };
}
