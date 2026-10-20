import { cn } from "../../lib/cn.js";

export interface TabItem {
  id: string;
  label: string;
}

interface TabsProps {
  items: TabItem[];
  activeId: string;
  onChange: (id: string) => void;
  className?: string;
}

/** Underline tab strip. Presentational only — App.tsx's real nav uses react-router NavLink directly. */
export function Tabs({ items, activeId, onChange, className }: TabsProps) {
  return (
    <div role="tablist" className={cn("flex gap-1 border-b border-surface-4", className)}>
      {items.map((item) => {
        const active = item.id === activeId;
        return (
          <button
            key={item.id}
            role="tab"
            aria-selected={active}
            onClick={() => onChange(item.id)}
            className={cn(
              "px-4 py-3 text-sm transition-colors duration-fast ease-standard",
              active
                ? "border-b-2 border-accent font-semibold text-text-primary"
                : "text-text-muted hover:text-text-primary",
            )}
          >
            {item.label}
          </button>
        );
      })}
    </div>
  );
}
