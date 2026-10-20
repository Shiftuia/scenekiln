import type { ChunkTranscript } from "./overlap.js";
import type { EntityItem, ThreadItem, RelationItem } from "./schema.js";
import { normLine } from "./overlap.js";

export function renderRoster(characters: { name: string; playerName?: string; description?: string }[]): string {
  if (!characters.length) return "(нет данных)";
  return characters
    .map((c) => `- ${c.name} (игрок: ${c.playerName ?? "?"}): ${(c.description ?? "").slice(0, 300)}`)
    .join("\n");
}

export function renderKnownEntities(priorEntities: EntityItem[], priorThreads: ThreadItem[] = [], priorRelations: RelationItem[] = []): string {
  if (!priorEntities.length && !priorThreads.length && !priorRelations.length) {
    return "(нет — это первая записанная сессия)";
  }
  const ents = new Map<string, EntityItem>();
  for (const e of priorEntities) {
    const k = normLine(e.name);
    const ex = ents.get(k);
    if (ex) {
      ex.aliases = [...new Set([...ex.aliases, ...e.aliases])];
      ex.description = `${ex.description} | ${e.description}`;
      ex.status = e.status;
    } else {
      ents.set(k, { ...e, aliases: [...e.aliases] });
    }
  }

  const lines = [...ents.values()].map(
    (e) =>
      `- [${e.type}${e.role !== "none" ? "/" + e.role : ""}] ${e.name}${
        e.aliases.length ? ` (алиасы: ${e.aliases.join(", ")})` : ""
      } — ${e.description} Статус: ${e.status}`,
  );
  const threads = priorThreads.map(
    (t) => `- [${t.status}] ${t.title}: ${t.description}${t.given_by ? ` Дал: ${t.given_by}.` : ""}`,
  );
  const rels = priorRelations.map((r) => `- ${r.from} — ${r.label} → ${r.to}`);

  return `СУЩНОСТИ:\n${lines.join("\n") || "(нет)"}\n\nНИТИ/ЗАДАНИЯ:\n${
    threads.join("\n") || "(нет)"
  }\n\nСВЯЗИ:\n${rels.join("\n") || "(нет)"}`;
}

export function renderTranscript(chunks: ChunkTranscript[]): string {
  return chunks
    .map(
      (c) =>
        `=== ЧАНК ${c.index} ===\n${c.lines
          .map((l) => (l.speaker ? `S${l.speaker}: ${l.text}` : l.text))
          .join("\n")}`,
    )
    .join("\n\n");
}
