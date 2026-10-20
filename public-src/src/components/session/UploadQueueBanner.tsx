import { Button } from "../ui/index.js";
import type { UploadItem } from "../../lib/recording-engine.js";

interface UploadQueueBannerProps {
  items: UploadItem[];
  onRetry: () => void;
}

/** Ported from renderUploadStatus()/#uploadQueueRow; extended with per-status counts and next-retry timing so a silent stuck queue is visible. */
export function UploadQueueBanner({ items, onRetry }: UploadQueueBannerProps) {
  if (items.length === 0) return null;
  const failed = items.filter((i) => i.status === "failed" && i.nextRetryAt === undefined).length;
  const retrying = items.filter((i) => i.status === "failed" && i.nextRetryAt !== undefined).length;
  const uploading = items.filter((i) => i.status === "uploading").length;
  const pending = items.length - failed - retrying;
  const nextRetryAt = items
    .filter((i) => i.nextRetryAt !== undefined)
    .map((i) => i.nextRetryAt as number)
    .sort((a, b) => a - b)[0];
  const parts: string[] = [];
  if (uploading) parts.push(`${uploading} uploading…`);
  if (retrying) {
    const secs = nextRetryAt ? Math.max(0, Math.round((nextRetryAt - Date.now()) / 1000)) : 0;
    parts.push(`${retrying} retrying (next in ${secs}s)`);
  }
  if (failed) parts.push(`${failed} failed — needs manual retry`);
  if (pending - uploading > 0) parts.push(`${pending - uploading} queued`);
  return (
    <div className="flex items-center gap-3 rounded-md border border-surface-5 bg-surface-3 px-3 py-2 text-sm">
      <span className={failed ? "text-state-error" : "text-text-muted"}>{parts.join(", ")}</span>
      {failed > 0 && (
        <Button variant="secondary" onClick={onRetry}>
          Retry uploads
        </Button>
      )}
    </div>
  );
}
