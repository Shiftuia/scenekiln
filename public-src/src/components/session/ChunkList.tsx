import { cn } from "../../lib/cn.js";
import type { SessionStateSnapshot } from "../../lib/types.js";

interface ChunkListProps {
  chunks: SessionStateSnapshot["chunks"];
  retryingIds: Set<string>;
  onSelect: (id: string) => void;
  onRetry: (id: string) => void;
  /** Global paid-calls kill switch (settings.paidCallsEnabled) — a failed chunk's retry always re-runs at least one billed stage (§2), so Retry is disabled with an explanation while it's off rather than queuing a retry doomed to fail server-side too. */
  paidCallsEnabled: boolean;
}

/** Ported from the #chunkList pill rendering in render(). */
export function ChunkList({ chunks, retryingIds, onSelect, onRetry, paidCallsEnabled }: ChunkListProps) {
  if (!chunks.length) return <p className="text-sm text-text-faint">No segments in this session yet.</p>;
  return (
    <div className="flex flex-wrap gap-1.5">
      {chunks.map((c) => {
        if (c.status !== "FAILED") {
          const title = c.error || (c.status === "DONE" && c.reason ? (c.reason.startsWith("skipped:") ? c.reason : `No new image: ${c.reason}`) : c.status);
          return (
            <button
              key={c.id}
              type="button"
              title={title}
              onClick={() => onSelect(c.id)}
              className={cn(
                "rounded-md border border-transparent px-2 py-1 font-mono text-xs",
                c.status === "DONE" ? "bg-state-success/15 text-state-success" : "bg-surface-3 text-text-muted",
              )}
            >
              {c.id}
            </button>
          );
        }
        const retrying = retryingIds.has(c.id);
        const disabled = retrying || !paidCallsEnabled;
        const title = !paidCallsEnabled
          ? "Retry is disabled: paid provider calls are turned off on this server (PAID_CALLS_ENABLED)."
          : c.error || c.status;
        return (
          <span
            key={c.id}
            className="inline-flex items-center gap-1 rounded-md bg-state-error/15 px-2 py-1 font-mono text-xs text-state-error"
          >
            <button
              type="button"
              title={c.error || c.status}
              onClick={() => onSelect(c.id)}
              className="hover:underline focus:outline-none"
            >
              {c.id}
            </button>
            <button
              type="button"
              disabled={disabled}
              aria-label={retrying ? `Retrying ${c.id}` : `Retry ${c.id}: ${c.error || "failed"}`}
              title={title}
              onClick={() => {
                if (!paidCallsEnabled || retrying) return;
                if (!window.confirm(`Retry ${c.id}? This re-runs the failed stage (and any after it) with a real, billed provider call.`)) return;
                onRetry(c.id);
              }}
              className="underline decoration-dotted hover:opacity-80 disabled:cursor-not-allowed disabled:opacity-60 disabled:no-underline focus:outline-none"
            >
              {retrying ? " (retrying…)" : " (retry)"}
            </button>
          </span>
        );
      })}
    </div>
  );
}
