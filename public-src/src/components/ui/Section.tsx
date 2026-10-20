import { useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { cn } from "../../lib/cn.js";

interface SectionProps {
  title: string;
  children: ReactNode;
  defaultOpen?: boolean;
  badgeCount?: number;
  className?: string;
}

/**
 * Collapsible section. When `badgeCount` is given it renders a live count on
 * the collapsed summary — a collapsed section
 * with live-updating content (activity log etc.) need a visible signal that
 * they're actually populating.
 */
export function Section({ title, children, defaultOpen = false, badgeCount, className }: SectionProps) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className={cn("rounded-lg border border-surface-4 bg-surface-2", className)}>
      <button
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center gap-2 px-4 py-3 text-left text-sm font-medium text-text-primary"
      >
        <ChevronRight
          className={cn("h-4 w-4 text-text-faint transition-transform duration-fast ease-standard", open && "rotate-90")}
        />
        <span>{title}</span>
        {badgeCount !== undefined && (
          <span className="ml-auto rounded-full bg-surface-4 px-2 py-0.5 text-xs text-text-muted">{badgeCount}</span>
        )}
      </button>
      {open && <div className="border-t border-surface-4 px-4 py-3">{children}</div>}
    </div>
  );
}
