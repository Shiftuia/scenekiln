import type { FactNodeType } from "../../lib/types.js";

/** Data payload carried on each React Flow node — see FactGraphCanvas for the node component API. */
export interface FactGraphNodeData extends Record<string, unknown> {
  label: string;
  type: FactNodeType;
  degree: number;
  size: number;
  aliasCount: number;
  /** Set by FactGraphCanvas per-render from the hovered node's neighbourhood — not stored per-node. */
  dimmed?: boolean;
  emphasized?: boolean;
  /** Louvain community index from detectCommunities, or null/undefined for unclustered singletons. */
  clusterId?: number | null;
}

export interface FactGraphEdgeData extends Record<string, unknown> {
  edgeType: string;
  confidence?: "high" | "medium" | "low" | "stated" | "suspected";
  /** Index/count within same-pair edges (regardless of direction) — FloatingEdge fans these apart so they don't overlap. */
  parallelIndex?: number;
  parallelCount?: number;
  /** Position (0-1) of this edge's label along its path — spreads labels of different edges that converge on the same busy node instead of stacking them all at the midpoint. */
  labelT?: number;
}

export type LayoutMode = "organic" | "dagre";

/** The four mutually-exclusive graph grouping modes surfaced by GroupingControl. */
export type GroupingMode = "none" | "community" | "ego" | "temporal";
