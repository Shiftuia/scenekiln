import type { ChunkTranscript } from "./overlap.js";
import type { EntityItem, ThreadItem, RelationItem } from "./schema.js";
import { normLine } from "./overlap.js";
import { LABEL_CHUNK, LABEL_ENTITIES, LABEL_RELATIONS, LABEL_THREADS } from "./prompts.js";

export function renderRoster(characters: { name: string; playerName?: string; description?: string }[]): string {
  if (!characters.length) return "(no data)";
  return characters
    .map((c) => `- ${c.name} (player: ${c.playerName ?? "?"}): ${(c.description ?? "").slice(0, 300)}`)
    .join("\n");
}

export function renderKnownEntities(priorEntities: EntityItem[], priorThreads: ThreadItem[] = [], priorRelations: RelationItem[] = []): string {
  if (!priorEntities.length && !priorThreads.length && !priorRelations.length) {
    return "(none - this is the first recorded session)";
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
        e.aliases.length ? ` (aliases: ${e.aliases.join(", ")})` : ""
      } — ${e.description} Status: ${e.status}`,
  );
  const threads = priorThreads.map(
    (t) => `- [${t.status}] ${t.title}: ${t.description}${t.given_by ? ` Given by: ${t.given_by}.` : ""}`,
  );
  const rels = priorRelations.map((r) => `- ${r.from} — ${r.label} → ${r.to}`);

  return `${LABEL_ENTITIES}:\n${lines.join("\n") || "(none)"}\n\n${LABEL_THREADS}:\n${
    threads.join("\n") || "(none)"
  }\n\n${LABEL_RELATIONS}:\n${rels.join("\n") || "(none)"}`;
}

export function renderTranscript(chunks: ChunkTranscript[]): string {
  return chunks
    .map(
      (c) =>
        `=== ${LABEL_CHUNK} ${c.index} ===\n${c.lines
          .map((l) => (l.speaker ? `S${l.speaker}: ${l.text}` : l.text))
          .join("\n")}`,
    )
    .join("\n\n");
}
