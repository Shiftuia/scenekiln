import { useState } from "react";
import { isDeleteConfirmed } from "../../lib/app-routing.js";
import type { AnalyticsConsent } from "../../hooks/useAnalyticsConsent.js";
import { Toggle } from "../ui/index.js";

interface AccountPrivacyCardProps {
  /** Hosted + POSTHOG_KEY configured server-side. The analytics section only renders at all when this is true — otherwise the account-level opt-in endpoint doesn't even get called. */
  analyticsAvailable?: boolean;
  /**
   * Lifted to App.tsx: a second useAnalyticsConsent()
   * instance here held its own stale copy of `consent`, so toggling this
   * card's switch never reflected the decision App.tsx's effect had
   * already acted on. One fetch, one source of truth.
   */
  consent: AnalyticsConsent | null;
  onSetOptIn: (optIn: boolean) => Promise<AnalyticsConsent>;
}

/**
 * GDPR self-service (§7 item 12): export everything the platform holds
 * about the signed-in account, or permanently delete it. Deletion cascades
 * every campaign this account owns and is irreversible — the typed
 * "delete" confirmation mirrors DeleteSessionDialog's pattern for the same
 * class of destructive action.
 */
export function AccountPrivacyCard({ analyticsAvailable, consent, onSetOptIn }: AccountPrivacyCardProps) {
  const [message, setMessage] = useState<string>();
  const [confirmText, setConfirmText] = useState("");
  const [deleting, setDeleting] = useState(false);

  async function exportAccount() {
    const response = await fetch("/api/account/export");
    if (!response.ok) throw new Error(((await response.json()) as { error?: string }).error ?? "Export failed");
    const url = URL.createObjectURL(await response.blob());
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "account-export.json";
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  async function deleteAccount() {
    if (confirmText.trim().toLowerCase() !== "delete") return;
    setDeleting(true);
    try {
      const response = await fetch("/api/account", { method: "DELETE" });
      const data = (await response.json()) as { error?: string };
      if (!response.ok) throw new Error(data.error ?? "Delete failed");
      window.location.href = "/";
    } catch (error) {
      setMessage((error as Error).message);
      setDeleting(false);
    }
  }

  return (
    <section className="rounded-lg border border-surface-4 bg-surface-1 p-4 space-y-3">
      <div>
        <h2 className="font-display text-lg">Your account</h2>
        <p className="text-sm text-text-muted">Export everything the platform holds about your account, or permanently delete it.</p>
      </div>
      <button
        type="button"
        className="rounded border border-surface-4 px-3 py-2 text-sm"
        onClick={() => void exportAccount().catch((error) => setMessage(error.message))}
      >
        Export my account data
      </button>

      {analyticsAvailable && (
        <div className="space-y-2 border-t border-surface-4 pt-3">
          <h3 className="text-sm font-semibold text-text-primary">Product analytics</h3>
          <p className="text-sm text-text-muted">
            We use PostHog (EU region) to understand which features are used — clicks, page navigation, and session replays with all
            text and inputs masked. Your campaign content is never sent.
          </p>
          <Toggle
            id="analytics-opt-in-toggle"
            checked={consent?.optIn === true}
            onChange={() => void onSetOptIn(consent?.optIn !== true).catch((error: Error) => setMessage(error.message))}
            label={consent?.optIn === true ? "Analytics on" : "Analytics off"}
          />
        </div>
      )}

      <div className="space-y-2 border-t border-surface-4 pt-3">
        <p className="text-sm text-text-muted">
          Deleting your account permanently deletes every campaign you own (audio, transcripts, images, recaps) and removes you from
          campaigns you belong to. This cannot be undone.
        </p>
        <label className="block text-xs font-semibold uppercase tracking-wide text-text-faint">
          Type <strong className="text-text-primary">delete</strong> to confirm
        </label>
        <input
          className="w-full rounded border border-surface-4 bg-surface-0 px-2 py-1 text-sm"
          value={confirmText}
          onChange={(e) => setConfirmText(e.target.value)}
          autoComplete="off"
          spellCheck={false}
        />
        <button
          type="button"
          className="rounded bg-state-error px-3 py-2 text-sm text-surface-0 disabled:opacity-50"
          disabled={!isDeleteConfirmed(confirmText) || deleting}
          onClick={() => void deleteAccount()}
        >
          Delete my account
        </button>
      </div>
      {message && (
        <p className="text-sm text-state-error" role="alert">
          {message}
        </p>
      )}
    </section>
  );
}
