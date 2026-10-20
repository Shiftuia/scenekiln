import { useState } from "react";
import { Button, Modal } from "../ui/index.js";

interface AnalyticsConsentDialogProps {
  open: boolean;
  onClose: () => void;
  onDecide: (optIn: boolean) => Promise<void>;
}

/**
 * Product analytics opt-in question, hosted edition
 * only. Shown once per account when settings.analyticsAvailable is true and
 * the account has never answered (analytics_opt_in IS NULL) — see App.tsx.
 * "Decline" is rendered with the same visual weight as "Allow": this is not
 * a dark-pattern consent dialog, so there is no default/pre-highlighted
 * choice and no pre-checked box anywhere in this flow.
 */
export function AnalyticsConsentDialog({ open, onClose, onDecide }: AnalyticsConsentDialogProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function decide(optIn: boolean) {
    setBusy(true);
    setError("");
    try {
      await onDecide(optIn);
      onClose();
    } catch (err) {
      setError((err as Error).message || "Could not save your choice. Please retry.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open={open} onClose={onClose} title="Help improve Scenekiln?">
      <p className="text-sm text-text-muted">
        We'd like to use product analytics (PostHog, hosted in the EU) to understand which features are actually used.
      </p>
      <ul className="mt-2 list-disc pl-5 text-sm text-text-muted space-y-1">
        <li>What's collected: clicks, page navigation, and session replays with all text and inputs masked.</li>
        <li>Why: understanding which features are used, to prioritize what to build next.</li>
        <li>Who processes it: PostHog Inc., EU region (eu.i.posthog.com).</li>
        <li>How long it's kept: events for 1 year, session replays for 1 month.</li>
        <li>Your campaign content — transcripts, notes, cards, and Ask answers — is never sent, masked or not.</li>
      </ul>
      <p className="mt-2 text-sm text-text-muted">
        You can change this at any time in Settings → Privacy. Declining has no effect on anything else the app does.
      </p>
      {error && (
        <p role="alert" className="mt-2 text-sm text-state-error">
          {error}
        </p>
      )}
      <div className="mt-4 flex items-center justify-end gap-2">
        <Button variant="secondary" onClick={() => void decide(false)} disabled={busy}>
          Decline
        </Button>
        <Button onClick={() => void decide(true)} disabled={busy}>
          Allow
        </Button>
      </div>
    </Modal>
  );
}
