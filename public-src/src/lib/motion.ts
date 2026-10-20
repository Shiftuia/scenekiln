/**
 * JS mirror of the motion tokens in styles/tokens.css, for Framer Motion
 * consumers that need numeric durations/easing arrays rather than CSS
 * custom properties. Keep these two files in sync by hand — Framer Motion
 * cannot read CSS custom properties as transition values.
 */
export const DURATION = {
  fast: 0.15,
  base: 0.2,
  slow: 0.4,
  layout: 0.6,
} as const;

export const EASE = {
  standard: [0.4, 0, 0.2, 1],
  emphasized: [0.2, 0, 0, 1],
} as const;

/** State-feedback transition: use for hover/press/toggle, never delays a response. */
export const feedbackTransition = { duration: DURATION.fast, ease: EASE.standard };

/** Entrance transition: mounts, modals, panel reveals. */
export const entranceTransition = { duration: DURATION.slow, ease: EASE.emphasized };

/** Graph layout transition: node/edge repositioning only. */
export const layoutTransition = { duration: DURATION.layout, ease: EASE.emphasized };
