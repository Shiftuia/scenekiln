import { useState, type ReactNode } from "react";
import { cn } from "../../lib/cn.js";

interface TooltipProps {
  content: string;
  children: ReactNode;
  className?: string;
}

/** Hover/focus tooltip. No portal — fine at this app's nesting depth, avoids extra dependency. */
export function Tooltip({ content, children, className }: TooltipProps) {
  const [visible, setVisible] = useState(false);
  return (
    <span
      className={cn("relative inline-flex", className)}
      onMouseEnter={() => setVisible(true)}
      onMouseLeave={() => setVisible(false)}
      onFocus={() => setVisible(true)}
      onBlur={() => setVisible(false)}
    >
      {children}
      {visible && (
        <span
          role="tooltip"
          className="pointer-events-none absolute bottom-full left-1/2 z-10 mb-2 -translate-x-1/2 whitespace-nowrap rounded-md border border-surface-5 bg-surface-3 px-2 py-1 text-xs text-text-primary shadow-raised-1"
        >
          {content}
        </span>
      )}
    </span>
  );
}
