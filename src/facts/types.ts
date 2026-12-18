export const FACT_NODE_TYPES = ["character", "item", "place", "monster", "event", "faction", "quest"] as const;
export type FactNodeType = (typeof FACT_NODE_TYPES)[number];

/** Closed vocabulary for edge types (see fact-extraction-analysis.md §5). A type outside this list is normalized to `related_to` by the code, never rejected — the model's original string is kept in the edge's description so nothing is silently lost. */
export const FACT_EDGE_TYPES = [
  "met", "allied_with", "enemy_of", "member_of", "owns", "gave", "located_in",
  "present_at", "fought", "killed", "pursues", "given_by", "promised",
  "knows_about", "related_to",
] as const;
export type FactEdgeType = (typeof FACT_EDGE_TYPES)[number];

/** Normalizes a model-proposed edge type to the closed vocabulary; an unknown type falls back to `related_to` with the original string folded into the description so it isn't lost (see FACT_EDGE_TYPES doc). */
export function normalizeFactEdgeType(type: string, description: string): { type: FactEdgeType; description: string } {
  if ((FACT_EDGE_TYPES as readonly string[]).includes(type)) return { type: type as FactEdgeType, description };
  return { type: "related_to", description: description ? `[${type}] ${description}` : `[${type}]` };
}

/** Whether a character node is a player character (matched against the campaign roster by name/alias) or an NPC — set by code at reduce time, never by the model (see fact-extraction-analysis.md §3). Only meaningful for type==="character". */
export const FACT_CHARACTER_ROLES = ["pc", "npc"] as const;
export type FactCharacterRole = (typeof FACT_CHARACTER_ROLES)[number];

/** `model` = LLM extraction pipeline, `human_added`/`human_edited` = created/edited via the graph-edit API. Omitted on facts not yet persisted (CampaignGraphManager fills it in on insert). */
export const FACT_ORIGINS = ["model", "human_added", "human_edited"] as const;
export type FactOrigin = (typeof FACT_ORIGINS)[number];
export type FactReviewStatus = "unreviewed" | "confirmed" | "rejected";
export type FactConfidence = "high" | "medium" | "low";

export interface FactChange {
  /** "restored" is a purgeSessionContributions()-only reversal event (CampaignGraphManager doc comment) — never written by any live edit path. */
  action: "baseline" | "created" | "updated" | "deleted" | "restored";
  actor: "model" | "human" | "unknown";
  sessionId?: string;
  occurredAt: string;
}

export interface FactNode {
  id: string;
  type: FactNodeType;
  name: string;
  /** Alternate names/pronouns this entity has been referred to by (coreference resolution), e.g. ["she", "the ranger"]. */
  aliases: string[];
  description: string;
  /** pc|npc for type==="character", set deterministically by reduceSessionFacts from the campaign roster — never by the model. Undefined for non-character types. */
  role?: FactCharacterRole;
  /** True for an event/item node created with zero relations in the reduce response that introduced it (a spell cast, a status effect, a passing flash of light) — noise the UI hides by default rather than data worth deleting. Set deterministically by reduceSessionFacts, cleared by CampaignGraphManager.merge() the moment any edge touches the node. */
  incidental?: boolean;
  firstSeenSessionId: string;
  confidence?: FactConfidence;
  reviewStatus?: FactReviewStatus;
  origin?: FactOrigin;
  /** Optimistic-concurrency counter, bumped on every human edit. Omitted on facts not yet persisted. */
  version?: number;
  lastChange?: FactChange;
  updatedAt: string;
}

/**
 * Append-only: a fact that contradicts an earlier one is a NEW edge whose
 * `supersedes` points at the old edge's id, never an in-place overwrite —
 * so the graph shows a relationship's history across sessions instead of a
 * single fought-over "truth". A human PATCH is a different thing (see
 * CampaignGraphManager.updateEdge): it corrects a typo/mistake on the SAME
 * edge row (version bump), it does not create a superseding edge.
 */
export interface FactEdge {
  id: string;
  type: string;
  fromId: string;
  toId: string;
  description: string;
  sessionId: string;
  chunkId?: string;
  /** Whether this is happening now or a recounted past event (Rowan's earlier attack) — see fact-extraction-analysis.md §1.3. Undefined on pre-existing edges (treated as "now"). */
  when?: "now" | "past";
  /** "stated" (directly asserted) vs "suspected" (a character's guess, e.g. "probably hired by the cult") — undefined on pre-existing edges (treated as "stated"). */
  certainty?: "high" | "medium" | "low" | "stated" | "suspected";
  reviewStatus?: FactReviewStatus;
  origin?: FactOrigin;
  version?: number;
  createdAt: string;
  supersedes?: string;
  lastChange?: FactChange;
}

export interface CampaignGraph {
  nodes: FactNode[];
  edges: FactEdge[];
}

/** PATCH sent a stale `expectedVersion` — someone else edited this node/edge first. */
export class GraphConflictError extends Error {
  constructor() { super("This fact was changed by someone else. Reload and try again."); }
}

/** Node/edge id doesn't exist (or already soft-deleted) in this campaign. */
export class GraphNotFoundError extends Error {
  constructor(kind: "node" | "edge") { super(`Unknown ${kind}`); }
}

/** DELETE on a node that still has live edges, without cascade=true. */
export class GraphNodeHasEdgesError extends Error {
  constructor(public readonly edgeCount: number) {
    super(`Node has ${edgeCount} connected edge(s); pass cascade=true to delete them too`);
  }
}
