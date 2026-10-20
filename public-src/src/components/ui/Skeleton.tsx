import { cn } from "../../lib/cn.js";

/** Shimmering placeholder block for loading states. */
export function Skeleton({ className }: { className?: string }) {
  return (
    <div
      className={cn(
        "animate-pulse rounded-md bg-gradient-to-r from-surface-3 via-surface-4 to-surface-3 bg-[length:200%_100%]",
        className,
      )}
    />
  );
}
