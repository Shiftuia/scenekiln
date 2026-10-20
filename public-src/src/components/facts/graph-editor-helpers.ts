import type { FactEdge } from "../../lib/types.js";

/** True when deleting this node would also cascade-delete live connections — the case that needs an explicit confirm dialog rather than a single click. */
export function nodeHasLiveConnections(edges: FactEdge[], nodeId: string): boolean {
  return edges.some((e) => e.fromId === nodeId || e.toId === nodeId);
}

export function connectionCount(edges: FactEdge[], nodeId: string): number {
  return edges.filter((e) => e.fromId === nodeId || e.toId === nodeId).length;
}
