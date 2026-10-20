import type { Journey, JourneyStop } from "../../lib/types.js";

export interface StopPoint {
  stop: JourneyStop;
  x: number;
  y: number;
  label: string;
  fullLabel: string;
}

export interface LegPath {
  legId: string;
  d: string;
  midX: number;
  midY: number;
}

export interface JourneyLayout {
  points: StopPoint[];
  legPaths: LegPath[];
  width: number;
  height: number;
}

export const STOP_GAP = 220;
export const ROW_HEIGHT = 200;
export const MARGIN = 80;
export const MAX_LABEL_LENGTH = 20;

/** Truncates long stop labels with an ellipsis to prevent overlapping neighbouring nodes in the board-game snake layout. */
export function truncateLabel(name: string, maxLength: number = MAX_LABEL_LENGTH): string {
  const trimmed = name.trim();
  if (trimmed.length <= maxLength) return trimmed;
  return `${trimmed.slice(0, maxLength - 1).trimEnd()}…`;
}

/** Determines if the labels of two stop points on the same row collide horizontally given an estimated character width. */
export function labelsIntersect(p1: StopPoint, p2: StopPoint, charWidth: number = 8): boolean {
  if (p1.y !== p2.y) return false;
  const w1 = p1.label.length * charWidth;
  const w2 = p2.label.length * charWidth;
  const l1 = p1.x - w1 / 2;
  const r1 = p1.x + w1 / 2;
  const l2 = p2.x - w2 / 2;
  const r2 = p2.x + w2 / 2;
  return Math.max(l1, l2) < Math.min(r1, r2);
}

/**
 * Deterministic snake layout: stops run left-to-right in a row; when a row
 * would exceed `rowWidth`, the ribbon wraps to the next row (alternating
 * direction, like a boustrophedon) rather than shrinking node spacing — "as
 * a board game" per the card. Same data always produces the same picture
 * (no randomness, no physics) so the map never re-shuffles between loads.
 */
export function layoutJourney(journey: Journey, rowWidth: number, routeStyle: "cubic" | "jagged" = "cubic"): JourneyLayout {
  const perRow = Math.max(1, Math.floor((rowWidth - MARGIN * 2) / STOP_GAP) + 1);
  const points: StopPoint[] = journey.stops.map((stop, i) => {
    const row = Math.floor(i / perRow);
    const posInRow = i % perRow;
    const leftToRight = row % 2 === 0;
    const col = leftToRight ? posInRow : perRow - 1 - posInRow;
    return {
      stop,
      x: MARGIN + col * STOP_GAP,
      y: MARGIN + row * ROW_HEIGHT,
      label: truncateLabel(stop.name),
      fullLabel: stop.name,
    };
  });

  const byId = new Map(points.map((p) => [p.stop.id, p] as const));

  const legPaths: LegPath[] = journey.legs
    .map((leg) => {
      const from = byId.get(leg.fromStopId);
      const to = byId.get(leg.toStopId);
      if (!from || !to) return undefined;
      const sameRow = from.y === to.y;
      const midX = (from.x + to.x) / 2;
      const midY = (from.y + to.y) / 2;
      const d = routeStyle === "jagged"
        // Angular zig-zag: one kink point offset perpendicular to the straight line, no curve smoothing.
        ? `M ${from.x} ${from.y} L ${midX} ${sameRow ? from.y - 30 : midY} L ${to.x} ${to.y}`
        : sameRow
          ? `M ${from.x} ${from.y} C ${midX} ${from.y - 40}, ${midX} ${to.y - 40}, ${to.x} ${to.y}`
          : `M ${from.x} ${from.y} C ${from.x} ${from.y + ROW_HEIGHT / 2}, ${to.x} ${to.y - ROW_HEIGHT / 2}, ${to.x} ${to.y}`;
      return { legId: leg.id, d, midX, midY: sameRow ? midY - 20 : (from.y + to.y) / 2 };
    })
    .filter((l): l is LegPath => l !== undefined);

  const maxRow = points.length ? Math.max(...points.map((p) => p.y)) : 0;
  const width = Math.min(rowWidth, MARGIN * 2 + perRow * STOP_GAP);
  return { points, legPaths, width, height: maxRow + MARGIN * 2 };
}
