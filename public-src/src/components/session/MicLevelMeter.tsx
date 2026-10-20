import { useEffect, useRef } from "react";
import { cn } from "../../lib/cn.js";
import type { MicLevelReading, RecordingEngine } from "../../lib/recording-engine.js";

const TONE_CLASS: Record<MicLevelReading["tone"], string> = {
  quiet: "bg-text-faint",
  normal: "bg-state-success",
  over: "bg-state-error",
};

/**
 * Renders the mic level bar itself. Subscribes directly to the engine's
 * per-frame readings and writes to the DOM via refs — deliberately NOT
 * driven through React state/props, so the ~60/s meter updates never
 * trigger a TransportBar (or ancestor) re-render (task notes §3). Fixed
 * width, never shrinks (task notes: fixed min-width, `shrink-0`).
 */
export function MicLevelMeter({ engine }: { engine: RecordingEngine }) {
  const fillRef = useRef<HTMLDivElement>(null);
  const peakRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    return engine.subscribeMicLevel(({ pct, peakPct, tone }) => {
      if (fillRef.current) {
        fillRef.current.style.width = `${pct}%`;
        fillRef.current.className = cn("h-full rounded-full", TONE_CLASS[tone]);
      }
      if (peakRef.current) peakRef.current.style.left = `${peakPct}%`;
      if (trackRef.current) trackRef.current.setAttribute("aria-valuenow", String(Math.round(pct)));
    });
  }, [engine]);

  return (
    <div
      ref={trackRef}
      role="meter"
      aria-label="Mic level"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={0}
      className="relative h-2.5 w-20 shrink-0 overflow-hidden rounded-full border border-surface-5 bg-surface-1 sm:w-24"
    >
      <div ref={fillRef} className="h-full rounded-full bg-text-faint" style={{ width: "0%" }} />
      <div ref={peakRef} className="absolute inset-y-0 w-px bg-text-primary/70" style={{ left: "0%" }} />
    </div>
  );
}
