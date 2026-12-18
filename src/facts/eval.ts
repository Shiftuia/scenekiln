import type { CampaignGraph } from "./types.js";

export interface GoldenSet {
  nodes: { id: string; name: string; aliases?: string[]; confidence?: "high" | "medium" | "low" }[];
  edges: { id: string; from: string; to: string; type: string; importance: "core" | "nice"; confidence?: "high" | "medium" | "low"; cross_session?: boolean; session?: string; chunk?: number }[];
  not_nodes: { id: string; name?: string; what?: string }[];
  merges?: { id: string; canonical: string; variants: string }[];
}

// ё/е folding is intentional: Russian node names and aliases use the two spellings interchangeably.
const normalize = (name: string) => name.normalize("NFKC").trim().toLocaleLowerCase().replace(/ё/g, "е").replace(/[\s-]+/g, " ");

/** Builds the golden set's name/alias -> node-id lookup once, shared by evaluateFacts (final graph) and evaluateStageRecall (story/map intermediate output) so both measure recall against the identical vocabulary. */
function canonicalResolver(golden: GoldenSet): (name: string) => string | undefined {
  const names = new Map<string, string>();
  for (const node of golden.nodes) {
    for (const alias of [node.name, ...(node.aliases ?? [])]) names.set(normalize(alias), node.id);
  }
  return (name: string) => names.get(normalize(name));
}

/** Golden edge endpoints with "@party" expanded to the three PCs (golden node ids P1..P3) — the one list both evaluateFacts and evaluateStageRecall walk over. */
function expandPartyEdges<T extends { from: string }>(edges: T[]): T[] {
  return edges.flatMap((edge) => (edge.from === "@party" ? ["P1", "P2", "P3"].map((from) => ({ ...edge, from })) : [edge]));
}

export function evaluateFacts(graph: CampaignGraph, golden: GoldenSet) {
  const canonical = canonicalResolver(golden);
  const resolved = new Map(graph.nodes.map((node) => [node.id, canonical(node.name) ?? node.aliases.map(canonical).find(Boolean)]));
  const foundNodes = new Set([...resolved.values()].filter((id): id is string => !!id));
  const expectedNodes = golden.nodes.filter((node) => node.confidence !== "low");
  const noisy = graph.nodes.filter((node) => golden.not_nodes.some((bad) => [bad.name, bad.what].filter(Boolean).flatMap((n) => n!.replace(/[()]/g, " /").split("/").map(normalize)).some((name) => name && [node.name, ...node.aliases].some((candidate) => normalize(candidate) === name))));
  const duplicates = [...resolved.values()].filter((id): id is string => !!id).filter((id, i, all) => all.indexOf(id) !== i);
  const graphEdges = new Set(graph.edges.map((edge) => `${resolved.get(edge.fromId)}|${edge.type}|${resolved.get(edge.toId)}`));
  const missing = (importance: "core" | "nice") => expandPartyEdges(golden.edges.filter((edge) => edge.importance === importance && edge.confidence !== "low"))
    .filter((edge) => !graphEdges.has(`${edge.from}|${edge.type}|${edge.to}`));
  const core = missing("core");
  const nice = missing("nice");
  const denominator = (importance: "core" | "nice") => expandPartyEdges(golden.edges.filter((edge) => edge.importance === importance && edge.confidence !== "low")).length;
  const cross = expandPartyEdges(golden.edges.filter((edge) => edge.cross_session && edge.confidence !== "low"));
  const crossMissing = [...core, ...nice].filter((edge) => edge.cross_session);
  return {
    nodeRecall: { found: expectedNodes.filter((node) => foundNodes.has(node.id)).length, total: expectedNodes.length },
    core: { found: denominator("core") - core.length, total: denominator("core"), missing: core.map((e) => e.id) },
    nice: { found: denominator("nice") - nice.length, total: denominator("nice"), missing: nice.map((e) => e.id) },
    noisyNodes: noisy.map((n) => n.name), duplicates,
    crossSession: { found: cross.length - crossMissing.length, total: cross.length, missing: [...new Set(crossMissing.map((e) => e.id))] },
    unmatchedNodes: graph.nodes.filter((node) => !resolved.get(node.id)).map((node) => node.name),
  };
}

export interface MissingExample { id: string; from: string; to: string; type: string; session?: string; chunk?: number; quote?: string }

/**
 * Loosened intermediate-stage recall: did a core golden edge's TWO entities even get
 * mentioned together in this chunk's story/map output, regardless of relation type or
 * direction? A real edge type match is strictly harder than this and the full pipeline
 * (story -> map -> reduce) can still drop/mistype it downstream, so this is a ceiling on
 * what the later stages could possibly recover, not the final recall number (see
 * evaluateFacts for that). `mentionsByChunk` keys are `${sessionSlug}|chunk-NNN`
 * (chunk-NNN zero-padded 1-based, matching ChunkFactInput.chunkId); values are every
 * name string the stage output mentions for that chunk (story: who/target/new_entities/
 * speakers.character; map: raw entities[].name + relations[].from/to).
 */
export function evaluateStageRecall(golden: GoldenSet, sessionSlugs: Record<string, string>, mentionsByChunk: Map<string, string[]>) {
  const canonical = canonicalResolver(golden);
  const coreWithLocation = expandPartyEdges(golden.edges.filter((edge) => edge.importance === "core" && edge.confidence !== "low" && edge.session && edge.chunk));
  const missing: (MissingExample & { quote?: string })[] = [];
  let found = 0;
  for (const edge of coreWithLocation) {
    const slug = sessionSlugs[edge.session!];
    const key = slug ? `${slug}|chunk-${String(edge.chunk).padStart(3, "0")}` : undefined;
    const mentioned = new Set((key ? mentionsByChunk.get(key) : undefined)?.map(canonical).filter((id): id is string => !!id));
    if (mentioned.has(edge.from) && mentioned.has(edge.to)) found++;
    else missing.push({ id: edge.id, from: edge.from, to: edge.to, type: edge.type, session: edge.session, chunk: edge.chunk, quote: (edge as { quote?: string }).quote });
  }
  return { found, total: coreWithLocation.length, missing: missing.slice(0, 10) };
}
