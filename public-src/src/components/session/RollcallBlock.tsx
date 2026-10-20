import { useMemo, useState } from "react";
import { AlertTriangle, CheckCircle } from "lucide-react";
import { Banner, Button, Panel, Tooltip } from "../ui/index.js";
import { useRollcall } from "../../hooks/useRollcall.js";
import { RollcallDialog } from "./RollcallDialog.js";
import type { SessionStateSnapshot } from "../../lib/types.js";

interface RollcallBlockProps {
  campaignId: string;
  sessionId: string;
  /** Device ID of the microphone currently in use in the active recording (optional, used to detect mic mismatch vs. rollcall device). */
  currentDeviceId?: string | null;
  /** This session's chunks, for the per-chunk quality triangle and consecutive-failures banner (§5) — undefined (SessionTab not wired yet, or a test) just hides those two UI pieces. */
  chunks?: SessionStateSnapshot["chunks"];
  /** settings.rollcallConsecutiveFailuresBanner; default 3 when unset. */
  consecutiveFailuresBannerThreshold?: number;
}

/**
 * Ported from the #rollcallBlock markup + refreshRollcallStatus() in
 * public/control/index.html (ADR 0002). Purely
 * informational — never blocks recording (card §3).
 *
 * Quality states (§UI):
 * - No warning: rollcall complete and verification ok
 * - Yellow ⚠: incomplete or verification partial/unverified
 * - Red ⚠: verification failed or voices merged
 */
export function RollcallBlock({ campaignId, sessionId, currentDeviceId, chunks, consecutiveFailuresBannerThreshold }: RollcallBlockProps) {
  const { status, refresh, reuse, deleteSample, deleteAllSamples } = useRollcall(campaignId, sessionId);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [manageOpen, setManageOpen] = useState(false);

  // Per-chunk rollcall quality (§5): aggregated from speakerAttribution.quality,
  // which chunk-processor.ts sets on every chunk that went through a rollcall
  // quality check (both the rollcall-prefix and the llm-context fallback it
  // triggers) — a chunk with no rollcall attempted at all has no `quality` and
  // is excluded from both counts.
  const { failedChunkCount, qualityCheckedChunkCount, failureReasons, trailingFailureStreak } = useMemo(() => {
    const checked = (chunks ?? []).filter((c) => c.speakerAttribution?.quality !== undefined);
    const failed = checked.filter((c) => c.speakerAttribution!.quality === "failed");
    const reasons = Array.from(new Set(failed.flatMap((c) => c.speakerAttribution!.reasons ?? [])));
    let streak = 0;
    for (let i = (chunks ?? []).length - 1; i >= 0; i--) {
      const quality = (chunks ?? [])[i].speakerAttribution?.quality;
      if (quality === "failed") streak++;
      else if (quality !== undefined) break; // ok/degraded ends the trailing streak
    }
    return { failedChunkCount: failed.length, qualityCheckedChunkCount: checked.length, failureReasons: reasons, trailingFailureStreak: streak };
  }, [chunks]);
  const bannerThreshold = consecutiveFailuresBannerThreshold ?? 3;
  const showConsecutiveFailuresBanner = trailingFailureStreak >= bannerThreshold;

  if (!status) return null;
  const { recordedCount, totalCount, complete } = status.status;
  const showReuse = status.previousSessionId != null && recordedCount === 0;
  // §4: offer the reuse button regardless, but flag it when the previous
  // session's rollcall device differs from the one actually recording now —
  // a missing deviceId on either side is unknown, never treated as a mismatch.
  const reuseDeviceMismatch =
    currentDeviceId != null && status.previousSessionDeviceId != null && currentDeviceId !== status.previousSessionDeviceId;

  // Three-state quality indicator: ok / degraded / failed
  const verificationState = status.verified ?? null;
  const qualityFailed = verificationState === "failed";
  const qualityDegraded = !complete || verificationState === "partial" || verificationState === "unverified";
  const qualityOk = complete && (verificationState === "ok" || verificationState == null);

  // Device mismatch: rollcall was recorded with a different mic than what's active now
  const deviceMismatch =
    complete &&
    currentDeviceId != null &&
    status.deviceId != null &&
    currentDeviceId !== status.deviceId;

  return (
    <>
      {showConsecutiveFailuresBanner && (
        <Banner tone="warning">
          <span className="flex flex-wrap items-center gap-3">
            <span>Rollcall hasn't been recognized for {trailingFailureStreak} chunks in a row — voices aren't distinguishable.</span>
            <Button variant="secondary" onClick={() => setDialogOpen(true)}>
              Re-record voice check-in
            </Button>
          </span>
        </Banner>
      )}
      <Panel className="flex flex-wrap items-center gap-2 p-3 text-sm">
        <Tooltip content="Each speaker says one short phrase before recording starts, so the app can tell people apart later — one phrase is enough, no need to tell a story.">
          <span className="font-medium text-text-primary">Voice check-in</span>
        </Tooltip>
        <Button variant="secondary" onClick={() => setDialogOpen(true)} disabled={totalCount === 0}>
          Voice check-in
        </Button>
        <Button variant="ghost" onClick={() => setManageOpen((v) => !v)} disabled={recordedCount === 0}>
          Manage samples
        </Button>

        {/* Quality state indicator */}
        {qualityFailed && (
          <span role="status" className="inline-flex items-center gap-1 text-xs font-semibold text-state-error">
            <AlertTriangle className="h-3.5 w-3.5" />
            Voice check-in failed — speakers may not be labeled. Re-record to fix.
          </span>
        )}
        {!qualityFailed && qualityDegraded && (
          <span role="status" className="inline-flex items-center gap-1 text-xs font-semibold text-state-paused">
            <AlertTriangle className="h-3.5 w-3.5" />
            {!complete
              ? recordedCount === 0
                ? "No voice check-in recorded — recording still works, but speakers may not be labeled by name."
                : `Voice check-in incomplete (recorded ${recordedCount} of ${totalCount}) — recording still works, but speakers may not be labeled by name.`
              : "Voice check-in may be partially usable — some voices were not fully recognized."}
          </span>
        )}
        {qualityOk && complete && (
          <span role="status" className="inline-flex items-center gap-1 text-xs text-state-active">
            <CheckCircle className="h-3.5 w-3.5" />
            Voice check-in complete
          </span>
        )}

        <span className="text-xs text-text-faint">
          {totalCount ? `${recordedCount} of ${totalCount} recorded` : "No one to check in yet — add people first."}
        </span>

        {/* Per-chunk quality triangle (§5): distinct from the post-recording
            verification states above — this reflects how the rollcall actually
            held up chunk-by-chunk once the session was already recording. */}
        {failedChunkCount > 0 && (
          <Tooltip content={failureReasons.length ? failureReasons.join("; ") : "Rollcall could not be matched in some chunks."}>
            <span role="status" className="inline-flex items-center gap-1 text-xs font-semibold text-state-paused">
              <AlertTriangle className="h-3.5 w-3.5" />
              {`Rollcall failed in ${failedChunkCount} of ${qualityCheckedChunkCount} chunks`}
            </span>
          </Tooltip>
        )}

        {/* Device mismatch warning */}
        {deviceMismatch && (
          <div className="flex w-full items-center gap-2 text-xs">
            <span className="text-state-paused font-medium">
              ⚠ Microphone changed since the voice check-in.
            </span>
            <Button variant="ghost" onClick={() => setDialogOpen(true)}>
              Re-record
            </Button>
          </div>
        )}

        {/* Verification problems detail */}
        {status.verificationProblems && status.verificationProblems.length > 0 && (
          <details className="w-full text-xs text-text-faint">
            <summary className="cursor-pointer">Voice check-in verification details</summary>
            <ul className="mt-1 list-disc pl-4 space-y-0.5">
              {status.verificationProblems.map((p, i) => (
                <li key={i}>{p.message ?? p.kind}</li>
              ))}
            </ul>
          </details>
        )}

        {showReuse && (
          <div className="flex w-full items-center gap-2 text-xs text-text-faint">
            <span>
              A voice check-in from a previous session is available{reuseDeviceMismatch ? " (different microphone)" : ""}.
            </span>
            <Button variant="ghost" onClick={() => void reuse()}>
              Use previous check-in
            </Button>
          </div>
        )}

        {manageOpen && (
          <div className="w-full space-y-2 rounded-md border border-surface-5 bg-surface-1 p-3 text-xs">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-text-primary">Recorded samples</span>
              <Button
                variant="ghost"
                onClick={() => {
                  if (window.confirm("Delete all recorded samples for this session? This cannot be undone.")) void deleteAllSamples();
                }}
                disabled={recordedCount === 0}
              >
                Delete all
              </Button>
            </div>
            {status.characters.filter((c) => c.sample).map((c) => (
              <div key={c.id} className="flex items-center justify-between gap-2 rounded bg-panel/40 p-1.5">
                <span className="text-text-primary">{c.name}</span>
                <span className="text-text-faint">
                  {c.sample!.durationSeconds.toFixed(1)}s · {new Date(c.sample!.createdAt).toLocaleString()}
                  {c.sample!.deviceLabel ? ` · ${c.sample!.deviceLabel}` : ""}
                </span>
                <div className="flex items-center gap-1">
                  {c.sample!.url && (
                    <audio controls src={c.sample!.url} className="h-6" />
                  )}
                  <Button variant="ghost" onClick={() => void deleteSample(c.id)}>
                    Delete
                  </Button>
                </div>
              </div>
            ))}
            {recordedCount === 0 && <p className="text-text-faint">No samples recorded yet.</p>}
          </div>
        )}

        <RollcallDialog
          open={dialogOpen}
          campaignId={campaignId}
          sessionId={sessionId}
          characters={status.characters}
          onClose={() => setDialogOpen(false)}
          onDone={() => void refresh()}
        />
      </Panel>
    </>
  );
}
