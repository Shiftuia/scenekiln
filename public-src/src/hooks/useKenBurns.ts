import { useEffect, useMemo, useRef, useState } from "react";
import { computeKenBurnsKeyframes, prefersReducedMotion, type KenBurnsFit } from "../lib/kenBurns.js";

export interface KenBurnsOptions {
  /** Seeds the deterministic per-image start/end transform (image id or URL). */
  src: string;
  fit?: KenBurnsFit;
  /** One direction of the ping-pong, ms. Default 20s (docs/ken-burns.md: 15-25s per cycle). */
  durationMs?: number;
  zoomRange?: readonly [number, number];
  /** +/- % of container dimension. Ignored (forced to 0) when fit === "contain" — contain has no pannable margin. */
  panRangePct?: number;
  /** Settings-toggle value. Combined with prefers-reduced-motion internally; OS preference wins toward off. */
  enabled?: boolean;
}

export interface KenBurnsHandle {
  play: () => void;
  pause: () => void;
  playing: boolean;
  /** True when motion is suppressed (enabled=false or OS reduced-motion) and only the static baseline frame renders. */
  isStatic: boolean;
}

const CONTAIN_DEFAULTS = { zoomRange: [1.0, 1.03] as const, panRangePct: 0 };
const COVER_DEFAULTS = { zoomRange: [1.0, 1.08] as const, panRangePct: 3 };

/**
 * Applies a slow, seeded pan+zoom to `imgRef` inside `containerRef` via the
 * Web Animations API. Caller owns markup: container needs `overflow: hidden`
 * and a fixed size/aspect-ratio; img should be at least as large as the
 * baseline `fit` requires (e.g. object-fit: cover sizing) so the animation's
 * extra scale never reveals an edge.
 *
 * Renders a static, centered baseline frame (matching today's plain
 * object-fit look) whenever motion is suppressed, so toggling settings or OS
 * reduced-motion never causes layout shift — only the transform changes.
 */
export function useKenBurns(
  imgRef: React.RefObject<HTMLElement | null>,
  containerRef: React.RefObject<HTMLElement | null>,
  opts: KenBurnsOptions,
): KenBurnsHandle {
  const { src, fit = "cover", durationMs = 20000, enabled = true } = opts;
  const fitDefaults = fit === "contain" ? CONTAIN_DEFAULTS : COVER_DEFAULTS;
  const zoomRange = opts.zoomRange ?? fitDefaults.zoomRange;
  const panRangePct = fit === "contain" ? 0 : (opts.panRangePct ?? fitDefaults.panRangePct);

  const [osReducedMotion, setOsReducedMotion] = useState(prefersReducedMotion);
  const [playing, setPlaying] = useState(true);
  const animationRef = useRef<Animation | null>(null);

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = () => setOsReducedMotion(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  const isStatic = !enabled || osReducedMotion;

  const keyframes = useMemo(() => computeKenBurnsKeyframes(src, zoomRange, panRangePct), [src, zoomRange[0], zoomRange[1], panRangePct]);

  useEffect(() => {
    const el = imgRef.current;
    animationRef.current?.cancel();
    animationRef.current = null;
    if (!el) return;

    if (isStatic) {
      el.style.transform = "translate(0%, 0%) scale(1)";
      return;
    }

    const anim = el.animate(
      [
        { transform: `translate(${keyframes.fromX}%, ${keyframes.fromY}%) scale(${keyframes.fromScale})` },
        { transform: `translate(${keyframes.toX}%, ${keyframes.toY}%) scale(${keyframes.toScale})` },
      ],
      { duration: durationMs, direction: "alternate", iterations: Infinity, easing: "ease-in-out", fill: "both" },
    );
    if (!playing) anim.pause();
    animationRef.current = anim;

    return () => anim.cancel();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isStatic, keyframes, durationMs]);

  return {
    play: () => {
      setPlaying(true);
      animationRef.current?.play();
    },
    pause: () => {
      setPlaying(false);
      animationRef.current?.pause();
    },
    playing,
    isStatic,
  };
}
