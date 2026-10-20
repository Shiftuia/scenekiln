import { useState } from "react";
import { Button, Modal } from "../ui/index.js";

interface ConsentDialogProps {
  open: boolean;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}

/**
 * Gates the first recording of a campaign: server rejects sessions/start with
 * 409 RECORDING_CONSENT_REQUIRED until POST /api/campaigns/:id/consent has
 * been called for the current CONSENT_POLICY_VERSION (src/privacy/consent.ts).
 * SessionTab shows this in place of the record action when that check fails.
 */
export function ConsentDialog({ open, onClose, onConfirm }: ConsentDialogProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function handleConfirm() {
    setBusy(true);
    setError("");
    try {
      await onConfirm();
      onClose();
    } catch (err) {
      setError((err as Error).message || "Could not save consent. Please retry.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open={open} onClose={onClose} title="Recording consent">
      <p className="text-sm text-text-muted">
        This campaign records audio, transcribes it, and generates images and summaries from it. Before starting, confirm that
        everyone at the table has agreed to be recorded.
      </p>
      <p className="text-sm text-text-muted">
        See the <a href="/privacy" target="_blank" rel="noreferrer" className="underline">Privacy Policy</a> for what's collected, sent, and kept.
      </p>
      {error && (
        <p role="alert" className="mt-2 text-sm text-state-error">
          {error}
        </p>
      )}
      <div className="mt-4 flex items-center justify-end gap-2">
        <Button variant="ghost" onClick={onClose} disabled={busy}>
          Cancel
        </Button>
        <Button onClick={() => void handleConfirm()} disabled={busy}>
          Everyone agreed — start recording
        </Button>
      </div>
    </Modal>
  );
}
