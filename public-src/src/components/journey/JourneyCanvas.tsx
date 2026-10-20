import { useLayoutEffect, useRef, useState } from "react";
import type { Journey, JourneyTheme } from "../../lib/types.js";
import { JOURNEY_THEMES_CONFIG } from "./journey-theme.js";
import { layoutJourney } from "./journey-layout.js";

const MEDALLION_RADIUS = 46;

function medallionClipPath(shape: "circle" | "seal" | "hex", r: number): string {
  if (shape === "circle") return `circle(${r}px at center)`;
  if (shape === "hex") {
    const pts = Array.from({ length: 6 }, (_, i) => {
      const angle = (Math.PI / 3) * i - Math.PI / 2;
      return `${50 + 50 * Math.cos(angle)}% ${50 + 50 * Math.sin(angle)}%`;
    });
    return `polygon(${pts.join(", ")})`;
  }
  // "seal": a 12-point scalloped wax-seal outline.
  const pts = Array.from({ length: 24 }, (_, i) => {
    const angle = (Math.PI / 12) * i;
    const radius = i % 2 === 0 ? 50 : 42;
    return `${50 + radius * Math.cos(angle)}% ${50 + radius * Math.sin(angle)}%`;
  });
  return `polygon(${pts.join(", ")})`;
}

/**
 * SVG-only Journey map: no chart/curve library (d3-shape is allowed by the
 * card but the curves used here are plain cubic/line SVG path commands, so
 * it isn't needed). Renders one <svg> sized to the deterministic layout —
 * see journey-layout.ts for the stop/leg positions.
 */
export function JourneyCanvas({
  journey,
  theme,
  reducedMotion,
  onSelectStop,
}: {
  journey: Journey;
  theme: JourneyTheme;
  reducedMotion: boolean;
  onSelectStop?: (id: string) => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(1024);
  const [failedImages, setFailedImages] = useState<Set<string>>(() => new Set());

  useLayoutEffect(() => {
    if (!containerRef.current) return;
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (w) setWidth(w);
    });
    observer.observe(containerRef.current);
    return () => observer.disconnect();
  }, []);

  const config = JOURNEY_THEMES_CONFIG[theme];
  const layout = layoutJourney(journey, width, config.routeStyle);

  const handleImageError = (stopId: string) => {
    setFailedImages((prev) => {
      if (prev.has(stopId)) return prev;
      const next = new Set(prev);
      next.add(stopId);
      return next;
    });
  };

  if (journey.stops.length === 0) {
    return (
      <div ref={containerRef} className="rounded-lg border border-surface-4 p-12 text-center text-sm text-text-muted" style={{ background: config.backgroundColor }}>
        The route will appear after the first scenes.
      </div>
    );
  }

  return (
    <div ref={containerRef} className="overflow-x-auto rounded-lg border border-surface-4" style={{ background: config.backgroundColor, fontFamily: config.fontFamily }}>
      <svg width={layout.width} height={layout.height} viewBox={`0 0 ${layout.width} ${layout.height}`} role="img" aria-label="Campaign route">
        {layout.legPaths.map((leg) => {
          const journeyLeg = journey.legs.find((l) => l.id === leg.legId);
          if (!journeyLeg) return null;
          const iconPath = config.icons[journeyLeg.eventKind];
          return (
            <g key={leg.legId}>
              <path
                d={leg.d}
                fill="none"
                stroke={config.routeColor}
                strokeWidth={config.routeWidth}
                strokeDasharray={config.routeDash}
                strokeLinecap="round"
                className={reducedMotion ? "" : "transition-[stroke-dashoffset] duration-500"}
              />
              <g transform={`translate(${leg.midX - 8}, ${leg.midY - 8})`}>
                <rect width="16" height="16" rx="3" fill={config.backgroundColor} stroke={config.medallionBorderColor} />
                <path d={iconPath} stroke={config.labelColor} strokeWidth="1.4" fill="none" transform="scale(0.6)" />
              </g>
            </g>
          );
        })}

        {layout.points.map(({ stop, x, y, label }) => {
          const isCurrent = journey.current === stop.id;
          const hasImage = Boolean(stop.imageUrl) && !failedImages.has(stop.id);
          const initial = (stop.name.trim()[0] ?? "?").toUpperCase();
          return (
            <g
              key={stop.id}
              data-stop-id={stop.id}
              tabIndex={0}
              role="button"
              className="cursor-pointer focus:outline-none"
              transform={`translate(${x}, ${y})`}
              onClick={() => onSelectStop?.(stop.id)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onSelectStop?.(stop.id);
                }
              }}
            >
              <title>{stop.name}</title>
              <g style={{ clipPath: medallionClipPath(config.medallionShape, MEDALLION_RADIUS) }}>
                {hasImage ? (
                  <image
                    href={stop.imageUrl}
                    x={-MEDALLION_RADIUS}
                    y={-MEDALLION_RADIUS}
                    width={MEDALLION_RADIUS * 2}
                    height={MEDALLION_RADIUS * 2}
                    preserveAspectRatio="xMidYMid slice"
                    onError={() => handleImageError(stop.id)}
                  />
                ) : (
                  <g data-testid="node-placeholder" role="img" aria-label={stop.name}>
                    <rect
                      x={-MEDALLION_RADIUS}
                      y={-MEDALLION_RADIUS}
                      width={MEDALLION_RADIUS * 2}
                      height={MEDALLION_RADIUS * 2}
                      fill={config.backgroundColor}
                    />
                    <rect
                      x={-MEDALLION_RADIUS}
                      y={-MEDALLION_RADIUS}
                      width={MEDALLION_RADIUS * 2}
                      height={MEDALLION_RADIUS * 2}
                      fill={config.medallionBorderColor}
                      opacity={0.2}
                    />
                    <text
                      x="0"
                      y="2"
                      textAnchor="middle"
                      dominantBaseline="central"
                      fontSize="28"
                      fontWeight={700}
                      fill={config.labelColor}
                      opacity={0.85}
                      fontFamily={config.fontFamily}
                    >
                      {initial}
                    </text>
                  </g>
                )}
              </g>
              <circle
                r={MEDALLION_RADIUS}
                fill="none"
                stroke={isCurrent ? config.routeColor : config.medallionBorderColor}
                strokeWidth={isCurrent ? 4 : 2}
              />
              <text y={MEDALLION_RADIUS + 18} textAnchor="middle" fontSize="13" fontWeight={600} fill={config.labelColor}>
                <title>{stop.name}</title>
                {label}
              </text>
              {stop.summary && (
                <text y={MEDALLION_RADIUS + 34} textAnchor="middle" fontSize="11" fill={config.labelColor} opacity={0.8}>
                  <title>{stop.summary}</title>
                  {stop.summary.length > 40 ? `${stop.summary.slice(0, 40)}…` : stop.summary}
                </text>
              )}
            </g>
          );
        })}
      </svg>

      {journey.sessionMarks.length > 0 && (
        <div className="flex flex-wrap gap-3 border-t border-surface-4 p-3 text-xs" style={{ color: config.labelColor }}>
          {journey.sessionMarks.map((mark) => (
            <span key={mark.sessionId}>{mark.name || mark.sessionId} — {new Date(mark.occurredAt).toLocaleDateString()}</span>
          ))}
        </div>
      )}
    </div>
  );
}
