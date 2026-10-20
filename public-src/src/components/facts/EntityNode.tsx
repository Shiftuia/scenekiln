import { memo } from "react";
import { Handle, Position, type NodeProps } from "@xyflow/react";
import { Calendar, MapPin, Scroll, Skull, Sword, Users, User } from "lucide-react";
import { cn } from "../../lib/cn.js";
import type { FactNodeType } from "../../lib/types.js";
import { humanizeLabel, labelFontSize } from "./graph-layout.js";
import type { FactGraphNodeData } from "./types.js";

const TYPE_META: Record<FactNodeType, { icon: typeof User; ring: string; glow: string; bg: string; text: string }> = {
  character: { icon: User, ring: "border-entity-character", glow: "shadow-glow-gold", bg: "bg-entity-character/15", text: "text-entity-character" },
  item: { icon: Sword, ring: "border-entity-item", glow: "shadow-[0_0_0_1px_rgba(138,107,191,0.5),0_0_16px_rgba(138,107,191,0.4)]", bg: "bg-entity-item/15", text: "text-entity-item" },
  place: { icon: MapPin, ring: "border-entity-place", glow: "shadow-[0_0_0_1px_rgba(79,143,138,0.5),0_0_16px_rgba(79,143,138,0.4)]", bg: "bg-entity-place/15", text: "text-entity-place" },
  monster: { icon: Skull, ring: "border-entity-monster", glow: "shadow-glow-ember", bg: "bg-entity-monster/15", text: "text-entity-monster" },
  event: { icon: Calendar, ring: "border-entity-event", glow: "shadow-[0_0_0_1px_rgba(91,122,166,0.5),0_0_16px_rgba(91,122,166,0.4)]", bg: "bg-entity-event/15", text: "text-entity-event" },
  faction: { icon: Users, ring: "border-entity-faction", glow: "shadow-[0_0_0_1px_rgba(160,68,110,0.5),0_0_16px_rgba(160,68,110,0.4)]", bg: "bg-entity-faction/15", text: "text-entity-faction" },
  quest: { icon: Scroll, ring: "border-entity-quest", glow: "shadow-[0_0_0_1px_rgba(74,157,95,0.5),0_0_16px_rgba(74,157,95,0.4)]", bg: "bg-entity-quest/15", text: "text-entity-quest" },
};

/**
 * Custom React Flow node per entity type — real DOM, not a coloured circle
 * (task 5 point 1). Adding a new entity type: add its key to
 * FACT_NODE_TYPES (lib/types.ts, mirrors src/facts/types.ts) and an entry
 * here in TYPE_META; nothing else in the canvas needs to change since size,
 * dim/lift and layout are all type-agnostic.
 *
 * Hover lift/dim state is driven by the `dimmed`/`emphasized` className
 * flags FactGraphCanvas computes from the hovered node's neighbourhood,
 * not by local hover state — a single hover needs to affect every other
 * node at once, which only the parent can coordinate.
 */
function EntityNodeInner({ data, selected }: NodeProps & { data: FactGraphNodeData }) {
  const meta = TYPE_META[data.type] ?? TYPE_META.event;
  const Icon = meta.icon;
  const dimmed = !!data.dimmed;
  const emphasized = !!data.emphasized;
  const fontSize = labelFontSize(data.size);
  const label = humanizeLabel(data.label);

  return (
    <div
      className={cn(
        "group flex flex-col items-center gap-1 transition-[opacity,transform] duration-fast ease-standard",
        dimmed ? "opacity-[0.15]" : "opacity-100",
        emphasized && "scale-110",
      )}
      style={{ width: data.size + 40 }}
    >
      {/* Present-but-invisible and centered on the node (not Left/Right) — React Flow requires a
          Handle to connect an edge at all, but FloatingEdge computes its own anchor point on the
          circle's boundary from live node geometry, so the handle's own position must not bias it. */}
      <Handle type="target" position={Position.Top} className="!left-1/2 !top-1/2 opacity-0" />
      <Handle type="source" position={Position.Top} className="!left-1/2 !top-1/2 opacity-0" />
      <div
        className={cn(
          "flex items-center justify-center rounded-full border-2 bg-surface-2 transition-[box-shadow,transform] duration-fast ease-standard",
          meta.ring,
          meta.bg,
          (emphasized || selected) && meta.glow,
          (emphasized || selected) && "-translate-y-1",
        )}
        style={{ width: data.size, height: data.size }}
      >
        <Icon className={cn(meta.text)} style={{ width: data.size * 0.42, height: data.size * 0.42 }} />
      </div>
      <span
        className="line-clamp-2 max-w-[10rem] break-words rounded-sm bg-surface-0/70 px-1 text-center font-display leading-tight text-text-primary"
        style={{ fontSize }}
        title={label}
      >
        {label}
      </span>
      {data.degree > 0 && (
        <span
          className="rounded-full bg-surface-3 px-1.5 text-[11px] leading-4 text-text-muted"
          title={`${data.degree} connection${data.degree === 1 ? "" : "s"}`}
        >
          {data.degree} link{data.degree === 1 ? "" : "s"}
        </span>
      )}
    </div>
  );
}

export const EntityNode = memo(EntityNodeInner);

/** Non-interactive caption node dropped above the isolated-nodes grid ("Not yet connected") — plain text, no chrome. */
function SectionLabelNodeInner({ data }: NodeProps & { data: FactGraphNodeData }) {
  return <div className="whitespace-nowrap font-display text-[13px] text-text-muted">{data.label}</div>;
}
const SectionLabelNode = memo(SectionLabelNodeInner);

export const ENTITY_NODE_TYPES = { entity: EntityNode, sectionLabel: SectionLabelNode };
