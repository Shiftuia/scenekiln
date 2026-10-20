import type { HTMLAttributes } from "react";
import { cn } from "../../lib/cn.js";

export type BadgeTone = "accent" | "ember" | "success" | "error" | "neutral" | keyof typeof ENTITY_TONES;

const ENTITY_TONES = {
  character: "bg-entity-character/15 text-entity-character border-entity-character/40",
  item: "bg-entity-item/15 text-entity-item border-entity-item/40",
  place: "bg-entity-place/15 text-entity-place border-entity-place/40",
  monster: "bg-entity-monster/15 text-entity-monster border-entity-monster/40",
  event: "bg-entity-event/15 text-entity-event border-entity-event/40",
  faction: "bg-entity-faction/15 text-entity-faction border-entity-faction/40",
  quest: "bg-entity-quest/15 text-entity-quest border-entity-quest/40",
} as const;

const TONE_CLASSES: Record<string, string> = {
  accent: "bg-accent/15 text-accent-strong border-accent/40",
  ember: "bg-ember/15 text-ember-strong border-ember/40",
  success: "bg-state-success/15 text-state-success border-state-success/40",
  error: "bg-state-error/15 text-state-error border-state-error/40",
  neutral: "bg-surface-4/60 text-text-muted border-surface-5",
  ...ENTITY_TONES,
};

interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  tone?: BadgeTone;
}

/** Pill badge. Entity-type tones (character/item/place/monster/event) are for graph node kinds. */
export function Badge({ tone = "neutral", className, ...props }: BadgeProps) {
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium",
        TONE_CLASSES[tone],
        className,
      )}
      {...props}
    />
  );
}
