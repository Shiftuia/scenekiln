import { cn } from "../../lib/cn.js";
import type { ConnStatus } from "../../hooks/useSessionEvents.js";

const LABEL: Record<ConnStatus, string> = { connecting: "Connecting…", live: "Live", stale: "Stale", down: "Reconnecting…" };
const DOT_CLASS: Record<ConnStatus, string> = {
  connecting: "bg-text-faint",
  live: "bg-state-success",
  stale: "bg-state-paused",
  down: "bg-state-error",
};
const TEXT_CLASS: Record<ConnStatus, string> = {
  connecting: "text-text-faint",
  live: "text-text-muted",
  stale: "text-state-paused",
  down: "text-state-error",
};

/** Ported from #connIndicator. */
export function ConnectionIndicator({ status }: { status: ConnStatus }) {
  return (
    <span className={cn("inline-flex items-center gap-1.5 text-xs", TEXT_CLASS[status])}>
      <span className={cn("h-1.5 w-1.5 rounded-full", DOT_CLASS[status])} />
      {LABEL[status]}
    </span>
  );
}
