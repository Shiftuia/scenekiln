import type pg from "pg";
import { config } from "../../config.js";
import { getActiveCoreEntities, getCoreThreads } from "./storage.js";
import type { CoreEntity, CoreThread, RenderCoreResult } from "./types.js";

/**
 * Estimates token count for text (chars / 2.2 for Russian text, measured in E2).
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 2.2);
}

function renderEntityLine(e: CoreEntity): string {
  const aliasStr = e.aliases && e.aliases.length > 0 ? ` (алиасы: ${e.aliases.join(", ")})` : "";
  const statusStr = e.current_status ? ` [Статус: ${e.current_status}]` : "";
  const summaryStr = e.summary ? `: ${e.summary}` : "";
  return `- [${e.kind}] **${e.canonical_name}**${aliasStr}${summaryStr}${statusStr}`;
}

function renderThreadLine(t: CoreThread): string {
  const statusStr = `[${t.status}]`;
  const summaryStr = t.summary ? `: ${t.summary}` : "";
  return `- [${t.kind}] **${t.title}** ${statusStr}${summaryStr}`;
}

function buildMarkdown(entities: CoreEntity[], threads: CoreThread[]): string {
  const lines: string[] = ["# ЯДРО КАМПАНИИ: СУЩНОСТИ И СЮЖЕТНЫЕ ЛИНИИ", ""];

  const pcs = entities.filter((e) => e.role === "pc");
  const nonPcs = entities.filter((e) => e.role !== "pc");

  if (pcs.length > 0) {
    lines.push("## Персонажи игроков");
    for (const pc of pcs) {
      lines.push(renderEntityLine(pc));
    }
    lines.push("");
  }

  if (nonPcs.length > 0) {
    lines.push("## Сущности");
    for (const e of nonPcs) {
      lines.push(renderEntityLine(e));
    }
    lines.push("");
  }

  const openThreads = threads.filter((t) => t.status !== "closed");
  const closedThreads = threads.filter((t) => t.status === "closed");

  if (openThreads.length > 0) {
    lines.push("## Открытые сюжетные линии");
    for (const t of openThreads) {
      lines.push(renderThreadLine(t));
    }
    lines.push("");
  }

  if (closedThreads.length > 0) {
    lines.push("## Завершенные сюжетные линии");
    for (const t of closedThreads) {
      lines.push(renderThreadLine(t));
    }
    lines.push("");
  }

  return lines.join("\n").trim();
}

/**
 * Renders the campaign core (entities + open threads) into markdown
 * within KNOWLEDGE_CORE_MAX_TOKENS.
 *
 * Priority order if over the limit:
 * 1. PCs always included
 * 2. Pinned entities and pinned threads always included
 * 3. Open threads (always before closed ones)
 * 4. NPCs / factions / places by (sessions_count DESC, mention_count DESC, recency DESC)
 * 5. Closed threads (dropped first if over limit)
 */
export async function renderCore(
  pool: pg.Pool,
  campaignId: string,
  maxTokens: number = config.knowledgeCoreMaxTokens,
): Promise<RenderCoreResult> {
  const allEntities = await getActiveCoreEntities(pool, campaignId);
  const allThreads = await getCoreThreads(pool, campaignId);

  // Group entities
  const pcs = allEntities.filter((e) => e.role === "pc");
  const pinnedEntities = allEntities.filter((e) => e.pinned && e.role !== "pc");
  const regularEntities = allEntities.filter((e) => !e.pinned && e.role !== "pc");

  // Sort regular entities by sessions_count DESC, mention_count DESC, last_session_id DESC NULLS LAST, updated_at DESC
  regularEntities.sort((a, b) => {
    if (b.sessions_count !== a.sessions_count) return b.sessions_count - a.sessions_count;
    if (b.mention_count !== a.mention_count) return b.mention_count - a.mention_count;
    const aLast = a.last_session_id ?? 0;
    const bLast = b.last_session_id ?? 0;
    if (bLast !== aLast) return bLast - aLast;
    return new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime();
  });

  // Group threads
  const pinnedThreads = allThreads.filter((t) => t.pinned);
  const openThreads = allThreads.filter((t) => !t.pinned && t.status !== "closed");
  const closedThreads = allThreads.filter((t) => !t.pinned && t.status === "closed");

  // Sort open threads by last_session_id DESC, updated_at DESC
  openThreads.sort((a, b) => {
    const aLast = a.last_session_id ?? 0;
    const bLast = b.last_session_id ?? 0;
    if (bLast !== aLast) return bLast - aLast;
    return new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime();
  });

  // Sort closed threads by closed_session_id DESC, updated_at DESC
  closedThreads.sort((a, b) => {
    const aClosed = a.closed_session_id ?? 0;
    const bClosed = b.closed_session_id ?? 0;
    if (bClosed !== aClosed) return bClosed - aClosed;
    return new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime();
  });

  // Mandatory items: PCs + pinned entities + pinned threads
  const includedEntities: CoreEntity[] = [...pcs, ...pinnedEntities];
  const includedThreads: CoreThread[] = [...pinnedThreads];

  // Candidates in priority order:
  // 1. open threads
  // 2. regular entities
  // 3. closed threads
  type Candidate = { type: "thread"; item: CoreThread } | { type: "entity"; item: CoreEntity };
  const candidates: Candidate[] = [
    ...openThreads.map((t) => ({ type: "thread" as const, item: t })),
    ...regularEntities.map((e) => ({ type: "entity" as const, item: e })),
    ...closedThreads.map((t) => ({ type: "thread" as const, item: t })),
  ];

  for (const cand of candidates) {
    const testEntities = cand.type === "entity" ? [...includedEntities, cand.item] : includedEntities;
    const testThreads = cand.type === "thread" ? [...includedThreads, cand.item] : includedThreads;
    const testMd = buildMarkdown(testEntities, testThreads);
    if (estimateTokens(testMd) <= maxTokens) {
      if (cand.type === "entity") includedEntities.push(cand.item);
      else includedThreads.push(cand.item);
    }
  }

  const markdown = buildMarkdown(includedEntities, includedThreads);
  const tokenCount = estimateTokens(markdown);

  return {
    markdown,
    tokenCount,
    entities: includedEntities,
    threads: includedThreads,
  };
}
