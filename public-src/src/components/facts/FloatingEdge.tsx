import { BaseEdge, EdgeLabelRenderer, useInternalNode, type Edge, type EdgeProps, type InternalNode, type Node } from "@xyflow/react";
import type { FactGraphEdgeData, FactGraphNodeData } from "./types.js";

const ANCHOR_GAP = 3; // px beyond the ring radius so the arrowhead tip touches the circle instead of burying its point inside it
const PARALLEL_ANGLE_STEP = 0.26; // rad between adjacent same-pair edges' anchor points on the circle
const PARALLEL_BOW_PX = 30; // px the midpoint of a parallel edge's curve is pushed off the straight line, per fan step

function nodeCenter(node: InternalNode<Node<FactGraphNodeData>> | undefined) {
  if (!node) return null;
  const size = node.data.size ?? 0;
  const width = node.measured?.width ?? size + 40;
  return {
    x: node.internals.positionAbsolute.x + width / 2,
    y: node.internals.positionAbsolute.y + size / 2,
    radius: size / 2,
  };
}

function rotate(x: number, y: number, angle: number) {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return { x: x * cos - y * sin, y: x * sin + y * cos };
}

/**
 * Edge type that anchors to circle *centers* and clips to each circle's boundary at render
 * time, instead of React Flow's default fixed-Handle routing (task: "floating edges"). Since
 * every node exposes the same left/right handles regardless of where its neighbour actually
 * sits, edges that go up/down/backward were forced through a short unnatural turn before
 * reaching a handle on the wrong side — this computes the anchor from the live node geometry
 * instead, so the line always approaches along the true center-to-center direction.
 *
 * `parallelIndex`/`parallelCount` (set by FactGraphCanvas per unordered node pair) fan out
 * same-pair edges around each circle and bow their midpoint apart, so N edges between the same
 * two nodes stay visually distinct instead of converging on one point.
 */
type FloatingEdgeData = FactGraphEdgeData;

export function FloatingEdge({ id, source, target, markerEnd, style, label, labelStyle, labelBgStyle, labelBgPadding, labelBgBorderRadius, data }: EdgeProps<Edge<FloatingEdgeData>>) {
  const sourceNode = useInternalNode(source) as InternalNode<Node<FactGraphNodeData>> | undefined;
  const targetNode = useInternalNode(target) as InternalNode<Node<FactGraphNodeData>> | undefined;
  const sc = nodeCenter(sourceNode);
  const tc = nodeCenter(targetNode);
  if (!sc || !tc) return null;

  const dx = tc.x - sc.x;
  const dy = tc.y - sc.y;
  const dist = Math.hypot(dx, dy) || 1;
  const ux = dx / dist;
  const uy = dy / dist;

  const count = data?.parallelCount ?? 1;
  const index = data?.parallelIndex ?? 0;
  const fan = count > 1 ? (index - (count - 1) / 2) : 0;
  const angle = fan * PARALLEL_ANGLE_STEP;

  const fromDir = rotate(ux, uy, angle);
  const toDir = rotate(-ux, -uy, -angle);

  const sourceX = sc.x + fromDir.x * (sc.radius + ANCHOR_GAP);
  const sourceY = sc.y + fromDir.y * (sc.radius + ANCHOR_GAP);
  const targetX = tc.x + toDir.x * (tc.radius + ANCHOR_GAP);
  const targetY = tc.y + toDir.y * (tc.radius + ANCHOR_GAP);

  const midX = (sourceX + targetX) / 2;
  const midY = (sourceY + targetY) / 2;
  // Perpendicular to the base center-to-center direction, so the bow direction stays stable
  // across the whole fan instead of each edge bowing along its own already-rotated anchor line.
  const perpX = -uy;
  const perpY = ux;
  const bow = fan * PARALLEL_BOW_PX;
  const controlX = midX + perpX * bow;
  const controlY = midY + perpY * bow;

  const path = fan === 0
    ? `M ${sourceX},${sourceY} L ${targetX},${targetY}`
    : `M ${sourceX},${sourceY} Q ${controlX},${controlY} ${targetX},${targetY}`;
  // Point on the path at parameter t (identity on a straight line, quadratic-bezier formula
  // otherwise). t defaults to the midpoint but can be shifted per-edge (data.labelT) so labels
  // of different edges converging on the same busy node don't stack on top of each other.
  const t = data?.labelT ?? 0.5;
  const oneMinusT = 1 - t;
  const labelX = fan === 0
    ? sourceX + (targetX - sourceX) * t
    : oneMinusT * oneMinusT * sourceX + 2 * oneMinusT * t * controlX + t * t * targetX;
  const labelY = fan === 0
    ? sourceY + (targetY - sourceY) * t
    : oneMinusT * oneMinusT * sourceY + 2 * oneMinusT * t * controlY + t * t * targetY;

  return (
    <>
      <BaseEdge id={id} path={path} markerEnd={markerEnd} style={style} />
      {label && (
        <EdgeLabelRenderer>
          <div
            style={{
              position: "absolute",
              transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
              ...labelBgStyle,
              background: labelBgStyle?.fill,
              padding: labelBgPadding ? `${labelBgPadding[1]}px ${labelBgPadding[0]}px` : undefined,
              borderRadius: labelBgBorderRadius,
              ...labelStyle,
              color: labelStyle?.fill,
              fontSize: labelStyle?.fontSize,
              fontWeight: labelStyle?.fontWeight,
              opacity: labelStyle?.opacity,
              pointerEvents: "none",
              whiteSpace: "nowrap",
            }}
          >
            {label}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
}

export const EDGE_TYPES = { floating: FloatingEdge };
