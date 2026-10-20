import dagre from "dagre";
import { forceCenter, forceCollide, forceLink, forceManyBody, forceSimulation } from "d3-force";
import { MarkerType, type Edge, type Node } from "@xyflow/react";
import type { FactGraphEdgeData, FactGraphNodeData } from "./types.js";
import type { CampaignGraph, FactEdge, FactNodeType } from "../../lib/types.js";

const NODE_BASE = 64;
const NODE_MAX_EXTRA = 56;

/** Bounded node size by edge degree — hub nodes read as important without dominating the viewport (task 5 point 6). */
export function sizeForDegree(degree: number, maxDegree: number): number {
  if (maxDegree <= 0) return NODE_BASE;
  const t = Math.sqrt(degree / maxDegree); // sqrt curve: early degree gains matter more than later ones
  return Math.round(NODE_BASE + t * NODE_MAX_EXTRA);
}

const MACHINE_IDENTIFIER = /^[A-Za-z0-9]+(_[A-Za-z0-9]+)+$/;

/**
 * Display-only cleanup for names that are really machine identifiers (e.g. seed/fixture data
 * that never got a human display name) — "RING_OF_INVISIBILITY" or "ring_of_invisibility" ->
 * "Ring Of Invisibility". Never touches the underlying data; a name with spaces (a real human
 * name) passes through unchanged — only underscore-joined identifiers get title-cased.
 */
export function humanizeLabel(name: string): string {
  if (!MACHINE_IDENTIFIER.test(name)) return name;
  return name.split("_").map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(" ");
}

/** Label font size as a function of node size — single source of truth, also used by EntityNode for the rendered label. */
export function labelFontSize(size: number): number {
  return Math.max(11, Math.min(14, 10 + size / 22));
}

const LABEL_CHAR_WIDTH_RATIO = 0.6; // rough average glyph width for the display font at a given px size
const LABEL_MAX_WIDTH = 160; // matches EntityNode's max-w-[10rem] wrap width
const LABEL_PADDING = 8; // EntityNode's px-1 on both sides of the label chip

function estimateLabelWidth(label: string, fontSize: number): number {
  const raw = label.length * fontSize * LABEL_CHAR_WIDTH_RATIO;
  return Math.min(raw, LABEL_MAX_WIDTH) + LABEL_PADDING;
}

/** Estimated on-canvas chip size for an edge label — same glyph-width heuristic as node labels, uncapped since edge labels don't wrap. */
export function edgeLabelDims(label: string, fontSize = 12): { width: number; height: number } {
  return { width: label.length * fontSize * LABEL_CHAR_WIDTH_RATIO + LABEL_PADDING, height: fontSize + 10 };
}

/**
 * A node's on-canvas footprint is wider than its circle: EntityNode renders
 * the label below the circle in a wrapper as wide as `size + 40`, so a long
 * label can overhang neighbouring nodes even when the circles themselves
 * don't touch. Layout/spacing math (circleLayout, dagreLayout, drift's
 * collide force) must all use this, not raw `data.size`, or labels overlap
 * neighbours whose circles never intersect.
 */
export function nodeFootprint(data: FactGraphNodeData): number {
  const fontSize = labelFontSize(data.size);
  return Math.max(data.size, estimateLabelWidth(data.label, fontSize)) + 16;
}

/**
 * Structured alternative to the organic d3-force drift layout (task 5 point
 * 9) — dagre gives a readable hierarchical placement in one pass, no
 * physics loop, good for "just show me the shape of this graph" without
 * waiting for it to settle.
 */
export function dagreLayout(nodes: Node<FactGraphNodeData>[], edges: Edge[]): Node<FactGraphNodeData>[] {
  const g = new dagre.graphlib.Graph();
  // nodesep/ranksep both keyed off the widest footprint (not a flat constant) so long labels
  // never touch their rank-neighbours; dagre packs disconnected components into the same
  // column when nodesep is too tight for their footprints, which is what produced the
  // single-vertical-stack look the operator flagged — this only shows up once labels are this wide.
  const maxFootprint = nodes.length ? Math.max(...nodes.map((n) => nodeFootprint(n.data))) : 0;
  g.setGraph({ rankdir: "LR", nodesep: Math.max(64, maxFootprint * 0.5), ranksep: Math.max(140, maxFootprint * 0.9) });
  g.setDefaultEdgeLabel(() => ({}));
  for (const n of nodes) {
    const width = nodeFootprint(n.data);
    const height = n.data.size + 52; // circle + up-to-2-line label + degree badge below it
    g.setNode(n.id, { width, height });
  }
  for (const e of edges) g.setEdge(e.source, e.target);
  dagre.layout(g);
  return nodes.map((n) => {
    const pos = g.node(n.id);
    return { ...n, position: { x: pos.x - n.data.size / 2, y: pos.y - n.data.size / 2 } };
  });
}

/** Nodes with no live edge — these get laid out separately so they never crowd the connected core. */
export function splitByDegree(nodes: Node<FactGraphNodeData>[]): { core: Node<FactGraphNodeData>[]; isolated: Node<FactGraphNodeData>[] } {
  const core = nodes.filter((n) => n.data.degree > 0);
  const isolated = nodes.filter((n) => n.data.degree === 0);
  return { core, isolated };
}

/** Bounding box of already-positioned nodes, in the same footprint terms circleLayout/dagreLayout use. */
export function layoutBBox(nodes: Node<FactGraphNodeData>[]) {
  if (nodes.length === 0) return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of nodes) {
    const half = nodeFootprint(n.data) / 2;
    minX = Math.min(minX, n.position.x - half);
    maxX = Math.max(maxX, n.position.x + half);
    minY = Math.min(minY, n.position.y - n.data.size / 2);
    maxY = Math.max(maxY, n.position.y + n.data.size / 2 + 40);
  }
  return { minX, minY, maxX, maxY };
}

const ISOLATED_ROW_GAP = 56;
const ISOLATED_COL_GAP = 24;

/**
 * Plain row/column grid for nodes with no connections — no force/hierarchy needed since there's
 * nothing to relate them to; a tidy grid under its own "Not yet connected" label reads as
 * obviously separate from the connected core instead of being scattered through it.
 */
export function isolatedGridLayout(nodes: Node<FactGraphNodeData>[], top: number): Node<FactGraphNodeData>[] {
  if (nodes.length === 0) return nodes;
  const cols = Math.max(1, Math.ceil(Math.sqrt(nodes.length * 1.6)));
  let x = 0, y = top, rowHeight = 0, col = 0;
  const positioned: Node<FactGraphNodeData>[] = [];
  for (const node of nodes) {
    positioned.push({ ...node, position: { x, y } });
    x += nodeFootprint(node.data) + ISOLATED_COL_GAP;
    rowHeight = Math.max(rowHeight, node.data.size + 56);
    col += 1;
    if (col >= cols) {
      col = 0;
      x = 0;
      y += rowHeight + ISOLATED_ROW_GAP;
      rowHeight = 0;
    }
  }
  return positioned;
}

/** A non-interactive text node used to caption the isolated-nodes grid on the canvas itself. */
export function sectionLabelNode(id: string, label: string, x: number, y: number): Node<FactGraphNodeData> {
  return {
    id,
    type: "sectionLabel",
    position: { x, y },
    draggable: false,
    selectable: false,
    data: { label, type: "event", degree: 0, size: 0, aliasCount: 0 },
  };
}

const CIRCLE_GAP = 32; // clearance between the widest two neighbouring footprints, beyond touching

/**
 * Simple deterministic starting layout before the drift simulation (or
 * dagre) takes over — a circle avoids every node spawning at (0,0) and
 * fighting for the same spot. The radius is sized off the widest node
 * footprint (circle + label) so adjacent nodes don't start out with their
 * labels already overlapping the neighbour's circle — previously this used
 * a flat `60 + n * 18` px/node budget that ignored label width entirely.
 */
export function circleLayout(nodes: Node<FactGraphNodeData>[]): Node<FactGraphNodeData>[] {
  const n = nodes.length;
  if (n === 0) return nodes;
  const maxFootprint = Math.max(...nodes.map((node) => nodeFootprint(node.data)));
  const minChord = maxFootprint + CIRCLE_GAP;
  const r = n === 1 ? 0 : Math.max(60, minChord / (2 * Math.sin(Math.PI / n)));
  return nodes.map((node, i) => {
    const angle = (2 * Math.PI * i) / n;
    return { ...node, position: { x: r * Math.cos(angle) + r, y: r * Math.sin(angle) + r } };
  });
}

interface OrganicDatum {
  id: string;
  x: number;
  y: number;
}

/**
 * "Organic" layout: run the same force simulation useGraphDrift used to animate continuously,
 * but to convergence in one synchronous pass (fixed tick count, no requestAnimationFrame loop)
 * so the result is a static, reproducible layout — the operator's call after killing Motion: keep the
 * organic *shape* the physics produces, drop the perpetual jitter.
 */
export function organicLayout(nodes: Node<FactGraphNodeData>[], edges: Edge[]): Node<FactGraphNodeData>[] {
  if (nodes.length === 0) return nodes;
  const datums: OrganicDatum[] = nodes.map((n) => ({ id: n.id, x: n.position.x, y: n.position.y }));
  const links = edges.map((e) => ({ source: e.source, target: e.target }));
  const sim = forceSimulation(datums)
    .force("charge", forceManyBody().strength(-40))
    .force("link", forceLink<OrganicDatum, { source: string | number; target: string | number }>(links).id((d) => d.id).distance(180).strength(0.05))
    .force("center", forceCenter(0, 0).strength(0.01))
    .force("collide", forceCollide<OrganicDatum>().radius((d: OrganicDatum) => {
      const node = nodes.find((n) => n.id === d.id);
      return node ? nodeFootprint(node.data) / 2 + 12 : 40;
    }))
    .stop();
  for (let i = 0; i < 300; i++) sim.tick();
  const byId = new Map(datums.map((d) => [d.id, d]));
  return nodes.map((n) => {
    const d = byId.get(n.id);
    return d ? { ...n, position: { x: d.x, y: d.y } } : n;
  });
}

/** Latest-non-superseded edges only — history stays in the detail panel (task 5 point 7 / RFC's supersede rule). */
export function latestEdges(graph: CampaignGraph): FactEdge[] {
  const superseded = new Set(graph.edges.map((e) => e.supersedes).filter(Boolean) as string[]);
  return graph.edges.filter((e) => !superseded.has(e.id));
}

export function buildElements(graph: CampaignGraph, hiddenTypes: Set<FactNodeType>, showIncidental: boolean) {
  const visibleNodes = graph.nodes.filter((n) => !hiddenTypes.has(n.type) && (showIncidental || !n.incidental));
  const visibleIds = new Set(visibleNodes.map((n) => n.id));
  const edges = latestEdges(graph).filter((e) => visibleIds.has(e.fromId) && visibleIds.has(e.toId));
  const degree = new Map<string, number>();
  for (const e of edges) {
    degree.set(e.fromId, (degree.get(e.fromId) ?? 0) + 1);
    degree.set(e.toId, (degree.get(e.toId) ?? 0) + 1);
  }
  const maxDegree = Math.max(0, ...degree.values());

  const pairIndex = new Map<string, number>();
  const pairCounts = new Map<string, number>();
  for (const e of edges) {
    const key = [e.fromId, e.toId].sort().join("|");
    pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1);
  }

  const edgesByNode = new Map<string, string[]>();
  for (const e of edges) {
    edgesByNode.set(e.fromId, [...(edgesByNode.get(e.fromId) ?? []), e.id]);
    edgesByNode.set(e.toId, [...(edgesByNode.get(e.toId) ?? []), e.id]);
  }
  for (const ids of edgesByNode.values()) ids.sort();

  const nodes: Node<FactGraphNodeData>[] = visibleNodes.map((n) => {
    const d = degree.get(n.id) ?? 0;
    return {
      id: n.id,
      type: "entity",
      position: { x: 0, y: 0 },
      data: { label: n.name, type: n.type, degree: d, size: sizeForDegree(d, maxDegree), aliasCount: n.aliases.length },
      ariaLabel: `${humanizeLabel(n.name)} (${n.type})`,
    };
  });

  const nodeNames = new Map(visibleNodes.map((node) => [node.id, humanizeLabel(node.name)]));
  const flowEdges: Edge<FactGraphEdgeData>[] = edges.map((e) => {
    const key = [e.fromId, e.toId].sort().join("|");
    const parallelIndex = pairIndex.get(key) ?? 0;
    pairIndex.set(key, parallelIndex + 1);

    const fromSiblings = edgesByNode.get(e.fromId) ?? [e.id];
    const toSiblings = edgesByNode.get(e.toId) ?? [e.id];
    const busyAtSource = fromSiblings.length >= toSiblings.length;
    const siblings = busyAtSource ? fromSiblings : toSiblings;
    const rank = siblings.indexOf(e.id);
    const spread = siblings.length > 1 ? rank / (siblings.length - 1) - 0.5 : 0;
    const labelT = busyAtSource ? 0.5 + spread * 0.34 : 0.5 - spread * 0.34;

    return {
      id: e.id,
      type: "floating",
      source: e.fromId,
      target: e.toId,
      label: humanizeLabel(e.type),
      ariaLabel: `${nodeNames.get(e.fromId) ?? "Unknown"} → ${humanizeLabel(e.type)} → ${nodeNames.get(e.toId) ?? "Unknown"}`,
      data: { edgeType: e.type, parallelIndex, parallelCount: pairCounts.get(key) ?? 1, labelT, confidence: e.certainty },
      style: { stroke: "var(--ink-500)", ...(e.certainty === "low" ? { strokeDasharray: "5 5", opacity: 0.45 } : {}) },
      labelStyle: { fill: "var(--gold-400)", fontSize: 12, fontWeight: 500 },
      labelBgStyle: { fill: "var(--color-surface-1)", fillOpacity: 0.92 },
      labelBgPadding: [4, 2] as [number, number],
      labelBgBorderRadius: 3,
      markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16, color: "var(--ink-500)" },
    };
  });

  return { nodes, flowEdges };
}

export function computeFocusId(hoveredId: string | null, selectedId: string | null): string | null {
  return hoveredId ?? selectedId ?? null;
}

export function computeNeighborhood(focusId: string, edges: Array<{ id: string; source: string; target: string }>) {
  const neighborNodeIds = new Set([focusId]);
  const neighborEdgeIds = new Set<string>();
  for (const e of edges) {
    if (e.source === focusId || e.target === focusId) {
      neighborEdgeIds.add(e.id);
      neighborNodeIds.add(e.source);
      neighborNodeIds.add(e.target);
    }
  }
  return { nodeIds: neighborNodeIds, edgeIds: neighborEdgeIds };
}
