/**
 * Pure Ken Burns transform math — no DOM. Split out from the hook so the
 * safety-critical numbers (docs/ken-burns.md §3: pan must never exceed the
 * margin the current zoom level actually created) can be unit-tested
 * without a browser.
 */

export type KenBurnsFit = "cover" | "contain";

export interface KenBurnsKeyframes {
  fromScale: number;
  toScale: number;
  fromX: number; // translate %, see computeKenBurnsKeyframes doc
  fromY: number;
  toX: number;
  toY: number;
}

/** FNV-1a hash normalized to [0, 1). Deterministic across runs/platforms — no Math.random, no crypto. */
export function seededUnitRandom(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 0x100000000;
}

/**
 * Builds a two-keyframe scale+pan animation track, seeded from `seed`
 * (image id/url) so the same image always gets the same direction and
 * zoom-in-vs-zoom-out choice within a session, while different images
 * diverge.
 *
 * Pan magnitude ramps together with zoom progress: 0 pan at the end sitting
 * at `zoomRange[0]` (no margin exists there — see docs/ken-burns.md §3),
 * full `panRangePct` pan at the end sitting at `zoomRange[1]`. Because a
 * WAAPI two-keyframe animation interpolates every property along the same
 * progress curve, pan and zoom reach their extremes together at every
 * intermediate frame too, so the pan magnitude required at any point never
 * outruns the margin that point's zoom level actually created.
 */
export function computeKenBurnsKeyframes(
  seed: string,
  zoomRange: readonly [number, number] = [1.0, 1.08],
  panRangePct = 3,
): KenBurnsKeyframes {
  const [minZoom, maxZoom] = zoomRange;
  const angle = seededUnitRandom(seed + ":angle") * 2 * Math.PI;
  const zoomIn = seededUnitRandom(seed + ":dir") >= 0.5;
  const dirX = Math.cos(angle);
  const dirY = Math.sin(angle);

  const fromScale = zoomIn ? minZoom : maxZoom;
  const toScale = zoomIn ? maxZoom : minZoom;
  const fromX = zoomIn ? 0 : dirX * panRangePct;
  const fromY = zoomIn ? 0 : dirY * panRangePct;
  const toX = zoomIn ? dirX * panRangePct : 0;
  const toY = zoomIn ? dirY * panRangePct : 0;

  return { fromScale, toScale, fromX, fromY, toX, toY };
}

/** The margin (as % of container dimension, per axis) a `cover`-fit image has left over at a given scale. */
export function coverMarginPct(scale: number): number {
  return ((scale - 1) / scale / 2) * 100;
}

export function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && !!window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}
