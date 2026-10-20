import { useEffect, useRef, useState } from "react";
import { Button, Input, Modal } from "../ui/index.js";
import { getJson } from "../../lib/api.js";
import { isDeleteConfirmed } from "../../lib/app-routing.js";
import type { SessionDeletePreview } from "../../lib/types.js";

interface DeleteSessionDialogProps {
  open: boolean;
  campaignId: string;
  sessionId: string;
  sessionLabel: string;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}

const DEADLINE_MS = 8000;

/**
 * Ported from public/control/session-delete.js's setupSessionDelete(): a
 * hung DELETE must not trap the DM here — past DEADLINE_MS the dialog can be
 * closed even though the request may still be in flight; completion is
 * reconciled by the caller's session-list refresh regardless of whether the
 * dialog is still open.
 */
export function DeleteSessionDialog({ open, campaignId, sessionId, sessionLabel, onClose, onConfirm }: DeleteSessionDialogProps) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [cancelDisabled, setCancelDisabled] = useState(false);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<SessionDeletePreview | null>(null);
  const deadlineTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Card step 4: "Will delete N facts and M edges; K facts stay because other
  // sessions built on them" — computed live, before the DM commits.
  useEffect(() => {
    if (!open) return;
    setPreview(null);
    getJson<SessionDeletePreview>(`/api/campaigns/${encodeURIComponent(campaignId)}/sessions/${encodeURIComponent(sessionId)}/delete-preview`)
      .then(setPreview)
      .catch(() => setPreview(null));
  }, [open, campaignId, sessionId]);

  function reset() {
    setValue("");
    setBusy(false);
    setCancelDisabled(false);
    setError("");
    if (deadlineTimer.current) clearTimeout(deadlineTimer.current);
  }

  function handleClose() {
    if (cancelDisabled) return;
    reset();
    onClose();
  }

  async function handleConfirm() {
    if (busy || !isDeleteConfirmed(value)) return;
    setBusy(true);
    setCancelDisabled(true);
    setError("");
    let deadlineHit = false;
    deadlineTimer.current = setTimeout(() => {
      deadlineHit = true;
      setCancelDisabled(false);
      setError("Still deleting… you can close this and keep working; the list will update once it finishes.");
    }, DEADLINE_MS);
    try {
      await onConfirm();
    } catch (err) {
      if (deadlineTimer.current) clearTimeout(deadlineTimer.current);
      setBusy(false);
      setCancelDisabled(false);
      setError((err as Error).message || "Could not delete the session. Please retry.");
      return;
    }
    if (deadlineTimer.current) clearTimeout(deadlineTimer.current);
    void deadlineHit;
    reset();
    onClose();
  }

  return (
    <Modal open={open} onClose={handleClose} title="Delete session?">
      <p className="text-sm text-text-muted">{sessionLabel}</p>
      <p className="mt-2 text-sm text-text-muted">
        Moves this session to trash. It stays recoverable for 30 days (Settings → Trash), after which it and its pictures, audio, transcripts, and analysis are permanently removed. Your campaign and other sessions remain.
      </p>
      {preview && (
        <p className="mt-2 text-sm text-text-muted">
          Will remove {preview.nodesRemoved} fact{preview.nodesRemoved === 1 ? "" : "s"} and {preview.edgesRemoved} connection{preview.edgesRemoved === 1 ? "" : "s"} from the graph
          {preview.nodesRetained > 0 ? `; ${preview.nodesRetained} fact${preview.nodesRetained === 1 ? "" : "s"} will stay because other sessions built on ${preview.nodesRetained === 1 ? "it" : "them"}.` : "."}
        </p>
      )}
      <label className="mb-1 mt-3 block text-xs font-semibold uppercase tracking-wide text-text-faint">
        Type <strong className="text-text-primary">delete</strong> to confirm
      </label>
      <Input autoFocus value={value} onChange={(e) => setValue(e.target.value)} autoComplete="off" spellCheck={false} />
      {error && (
        <p role="alert" className="mt-2 text-sm text-state-error">
          {error}
        </p>
      )}
      <div className="mt-4 flex items-center justify-end gap-2">
        <Button variant="ghost" onClick={handleClose} disabled={cancelDisabled}>
          Cancel
        </Button>
        <Button variant="destructive" onClick={() => void handleConfirm()} disabled={busy || value.trim().toLowerCase() !== "delete"}>
          Delete session
        </Button>
      </div>
    </Modal>
  );
}
