import { Badge, Banner, Button } from "../ui/index.js";
import type { VisualReadiness, VisualReadinessCharacter } from "../../lib/types.js";

interface VisualReadinessBannerProps {
  readiness: VisualReadiness | null;
  /** Owner-only action: PAID_CALLS_ENABLED off disables it with an explanation, same pattern as the chunk Retry button (§2) — a retry here always re-runs a billed vision call too. */
  isOwner: boolean;
  paidCallsEnabled: boolean;
  onRetry: () => void;
}

const STATUS_TONE = { stale: "neutral", generating: "accent", ready: "success", failed: "error" } as const;
const STATUS_LABEL = { stale: "queued", generating: "generating", ready: "ready", failed: "failed" } as const;

/**
 * UX review §B4: the old banner collapsed every character into
 * one generic sentence, so a GM stuck on a failed/PaidCallsDisabledError job
 * had no idea which character failed or why. Lists each character with its
 * own status + reason, and a per-character retry for a failed one.
 */
export function VisualReadinessBanner({ readiness, isOwner, paidCallsEnabled, onRetry }: VisualReadinessBannerProps) {
  if (!readiness) return <Banner tone="info">Checking campaign readiness…</Banner>;
  const reasons = new Set(readiness.reasons.map((r) => r.code));
  if (readiness.ready) return null;

  const retryTitle = !isOwner
    ? "Only the campaign owner can retry character appearances."
    : !paidCallsEnabled
      ? "Retry is disabled: paid provider calls are turned off on this server (PAID_CALLS_ENABLED)."
      : undefined;

  return (
    <Banner tone="warning" className="flex-col items-start gap-2">
      <span>
        {readiness.readyCount}/{readiness.total} character appearances ready.
        {reasons.has("CAMPAIGN_PHOTO_REQUIRED") && " Campaign photo required for session readiness and display. Upload it in Settings."}
      </span>
      {readiness.characters.length > 0 && (
        <ul className="flex w-full flex-col gap-1">
          {readiness.characters.map((ch) => (
            <CharacterRow key={ch.name} character={ch} />
          ))}
        </ul>
      )}
      {reasons.has("VISUALS_FAILED") && isOwner && (
        <Button variant="secondary" onClick={onRetry} disabled={!paidCallsEnabled} title={retryTitle}>
          Retry now
        </Button>
      )}
    </Banner>
  );
}

function CharacterRow({ character }: { character: VisualReadinessCharacter }) {
  return (
    <li className="flex flex-wrap items-center gap-2 text-xs">
      <Badge tone={STATUS_TONE[character.status]}>{STATUS_LABEL[character.status]}</Badge>
      <span className="font-medium">{character.name}</span>
      {character.status === "failed" && (
        <span className="text-text-muted">
          {character.error ?? "Preparation failed."}
          {character.retryAt ? ` Automatic retry at ${character.retryAt}.` : " Automatic retries exhausted; retry now or edit the description/reference."}
        </span>
      )}
    </li>
  );
}
