import { useState } from "react";
import { Calendar, ChevronDown, MapPin, Scroll, Skull, Sword, Users, User } from "lucide-react";
import { Panel } from "../ui/index.js";
import { cn } from "../../lib/cn.js";
import { FACT_NODE_TYPES, type FactNodeType } from "../../lib/types.js";

const TYPE_ICON: Record<FactNodeType, typeof User> = { character: User, item: Sword, place: MapPin, monster: Skull, event: Calendar, faction: Users, quest: Scroll };
const TYPE_DOT: Record<FactNodeType, string> = {
  character: "bg-entity-character",
  item: "bg-entity-item",
  place: "bg-entity-place",
  monster: "bg-entity-monster",
  event: "bg-entity-event",
  faction: "bg-entity-faction",
  quest: "bg-entity-quest",
};
const EDGE_KIND_HINT = "Arrows point from who/what did the action to who/what received it (e.g. owns → the item). Only the newest version of each connection is shown — earlier ones are kept in that fact's detail panel.";

interface LegendProps {
  hiddenTypes: Set<FactNodeType>;
  onToggleType: (type: FactNodeType) => void;
  nodeCountsByType: Record<string, number>;
}

/** Collapsible legend; each row doubles as a filter toggle (task 5 point 5). */
export function Legend({ hiddenTypes, onToggleType, nodeCountsByType }: LegendProps) {
  const [open, setOpen] = useState(() => window.matchMedia("(min-width: 768px)").matches);

  return (
    <Panel className="w-56 p-3 text-sm">
      <button
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center justify-between text-left font-display text-text-primary"
      >
        Legend
        <ChevronDown className={cn("h-4 w-4 text-text-faint transition-transform duration-fast ease-standard", open && "rotate-180")} />
      </button>
      {open && (
        <div className="mt-2 space-y-1">
          {FACT_NODE_TYPES.map((type) => {
            const Icon = TYPE_ICON[type];
            const hidden = hiddenTypes.has(type);
            return (
              <button
                key={type}
                onClick={() => onToggleType(type)}
                aria-pressed={!hidden}
                className={cn(
                  "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors duration-fast ease-standard hover:bg-surface-3",
                  hidden && "opacity-40",
                )}
              >
                <span className={cn("h-2.5 w-2.5 rounded-full", TYPE_DOT[type])} />
                <Icon className="h-3.5 w-3.5 text-text-muted" />
                <span className="flex-1 capitalize text-text-primary">{type}</span>
                <span className="text-xs text-text-faint">{nodeCountsByType[type] ?? 0}</span>
                {hidden && <span className="text-xs text-text-faint">hidden</span>}
              </button>
            );
          })}
          <p className="mt-2 border-t border-surface-4 pt-2 text-xs leading-relaxed text-text-faint">{EDGE_KIND_HINT}</p>
        </div>
      )}
    </Panel>
  );
}
