import type { HTMLAttributes } from "react";
import { cn } from "../../lib/cn.js";

/** Raised surface with layered shadow + faint inner light. The base building block for cards, toasts, modals. */
export function Panel({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        "rounded-lg border border-surface-4/60 bg-surface-2 shadow-raised-1",
        className,
      )}
      {...props}
    />
  );
}
