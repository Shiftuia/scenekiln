import { useState } from "react";
import { Clapperboard, Pencil, Tv, Trash2 } from "lucide-react";
import { Badge, Button, IconButton, Input, Toggle } from "../ui/index.js";
import { patchJson, methodJson } from "../../lib/api.js";
import { captureEvent } from "../../lib/analytics.js";
import { formatDuration } from "../../lib/duration.js";
import { PAID_CALLS_DISABLED_BUTTON_TITLE } from "../../lib/recap-playback.js";
import type { SessionSummary } from "../../lib/types.js";

interface SessionListProps {
  sessions: SessionSummary[];
  activeSessionId?: string;
  campaignId: string;
  recordingBusy: boolean;
  paidCallsEnabled?: boolean;
  onContinue: (id: string) => void;
  onInspect: (session: SessionSummary) => void;
  onRecap: (session: SessionSummary) => void;
  onDelete: (session: SessionSummary) => void;
  onRenamed: () => void;
}

/** Ported from renderSessions()'s per-session card, minus the wide-table layout it deliberately avoided. */
export function SessionList({ sessions, activeSessionId, campaignId, recordingBusy, paidCallsEnabled, onContinue, onInspect, onRecap, onDelete, onRenamed }: SessionListProps) {
  const [hideTest, setHideTest] = useState(false);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const testCount = sessions.filter((s) => s.testMode).length;
  const visible = hideTest ? sessions.filter((s) => !s.testMode) : sessions;

  async function deleteAllTestSessions() {
    if (!window.confirm(`Delete all ${testCount} test session(s) in this campaign? This cannot be undone.`)) return;
    setBulkDeleting(true);
    try {
      await methodJson("POST", `/api/campaigns/${campaignId}/sessions/delete-test-sessions`);
      onRenamed();
    } finally {
      setBulkDeleting(false);
    }
  }

  return (
    <div className="space-y-2">
      {testCount > 0 && (
        <div className="flex flex-wrap items-center gap-3 rounded-md border border-surface-4 bg-surface-2 px-3 py-2 text-xs">
          <Toggle id="hide-test-sessions" checked={hideTest} onChange={(e) => setHideTest(e.target.checked)} label={`Hide test sessions (${testCount})`} />
          <Button variant="destructive" className="ml-auto" onClick={() => void deleteAllTestSessions()} disabled={bulkDeleting}>
            Delete all test sessions
          </Button>
        </div>
      )}
      {visible.length === 0 ? (
        <p className="text-sm text-text-faint">{hideTest ? "No non-test sessions." : "No past sessions yet."}</p>
      ) : (
        visible.map((s) => (
          <SessionRow
            key={s.id}
            session={s}
            active={s.id === activeSessionId}
            activeSession={sessions.find((x) => x.id === activeSessionId) ?? null}
            campaignId={campaignId}
            recordingBusy={recordingBusy}
            paidCallsEnabled={paidCallsEnabled}
            onContinue={onContinue}
            onInspect={onInspect}
            onRecap={onRecap}
            onDelete={onDelete}
            onRenamed={onRenamed}
          />
        ))
      )}
    </div>
  );
}

function SessionRow({
  session,
  active,
  activeSession,
  campaignId,
  recordingBusy,
  paidCallsEnabled,
  onContinue,
  onInspect,
  onRecap,
  onDelete,
  onRenamed,
}: {
  session: SessionSummary;
  active: boolean;
  activeSession: SessionSummary | null;
  campaignId: string;
  recordingBusy: boolean;
  paidCallsEnabled?: boolean;
  onContinue: (id: string) => void;
  onInspect: (session: SessionSummary) => void;
  onRecap: (session: SessionSummary) => void;
  onDelete: (session: SessionSummary) => void;
  onRenamed: () => void;
}) {
  const [renaming, setRenaming] = useState(false);
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState(session.name || "");
  // Requirement the time shown is the recording start (recording_started_at), not updatedAt (which changes from a recap/facts/rename and would reorder sessions). createdAt is the fallback for a session that hasn't started recording yet.
  const startedAt = new Date(session.recordingStartedAt || session.createdAt);
  const startedLabel = isNaN(startedAt.getTime())
    ? session.id
    : startedAt.toLocaleDateString(undefined, { day: "2-digit", month: "short", year: "numeric" }) + ", " + startedAt.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  const durationLabel = session.recordedSeconds > 0 ? formatDuration(session.recordedSeconds) : null;
  const sequenceLabel = `Session ${session.sequenceNumber}`;
  const titleLabel = session.name ? `${sequenceLabel} · ${session.name}` : sequenceLabel;
  const statusLabel = active
    ? recordingBusy
      ? "Recording"
      : "Paused"
    : "Ended";
  const statusTone: "success" | "ember" | "error" = active ? (recordingBusy ? "ember" : "success") : "success";

  async function rename() {
    const name = nameDraft.trim();
    setRenaming(true);
    try {
      await patchJson(`/api/campaigns/${campaignId}/sessions/${session.id}`, { name });
      setEditingName(false);
      onRenamed();
    } finally {
      setRenaming(false);
    }
  }

  function confirmContinue() {
    const base = `Continue ${sequenceLabel.toLowerCase()} from ${startedLabel}? The recording will be appended to the end of this session.`;
    const message = activeSession && activeSession.id !== session.id
      ? `${base}\n\n${activeSession.sequenceNumber === session.sequenceNumber ? "The current session" : `Session ${activeSession.sequenceNumber}`} will be ended.`
      : base;
    if (!window.confirm(message)) return;
    onContinue(session.id);
  }

  const isPaidCallsBlocked = paidCallsEnabled === false && session.recapStatus !== "READY";
  const recapDisabled = recordingBusy || !session.recapEligible || isPaidCallsBlocked;
  const recapTitle = isPaidCallsBlocked
    ? PAID_CALLS_DISABLED_BUTTON_TITLE
    : session.recapEligible
      ? undefined
      : (session.recapIneligibleReason ?? "A recap needs enough scene images and captions from this session.");

  return (
    <div className={`rounded-lg border p-3 ${active ? "border-accent-muted bg-surface-3" : "border-surface-4 bg-surface-2"}`}>
      <div className="flex items-center gap-2">
        {editingName ? (
          <form className="min-w-0 flex-1" onSubmit={(event) => { event.preventDefault(); void rename(); }}>
            <Input autoFocus value={nameDraft} onChange={(event) => setNameDraft(event.target.value)} onKeyDown={(event) => {
              if (event.key === "Escape") { setNameDraft(session.name || ""); setEditingName(false); }
            }} />
          </form>
        ) : (
          <span className="min-w-0 flex-1 truncate text-sm font-semibold" title={session.id}>{titleLabel}</span>
        )}
        {session.testMode && <Badge tone="ember">test</Badge>}
        {session.stylePresetId && <Badge tone="accent" title="Style differs from the campaign">override</Badge>}
        <Badge tone={statusTone}>{statusLabel}</Badge>
        {!active && session.failedCount > 0 && <Badge tone="error">Has errors</Badge>}
      </div>
      <div className="mt-1 flex flex-wrap gap-3 text-xs text-text-faint">
        <span>
          {session.chunkCount} chunk{session.chunkCount === 1 ? "" : "s"}
        </span>
        <span className="text-state-success">{session.doneCount} ok</span>
        {session.failedCount > 0 && <span className="text-state-error">{session.failedCount} failed</span>}
        <span>{startedLabel}</span>
        {durationLabel && <span>{durationLabel}</span>}
      </div>
      <div className="mt-2 flex items-center gap-1">
        {!active && (
          <Button variant="secondary" onClick={() => onInspect(session)}>
            View
          </Button>
        )}
        <Button variant="secondary" onClick={confirmContinue} disabled={recordingBusy}>
          Continue
        </Button>
        <Button
          variant="secondary"
          onClick={() => onRecap(session)}
          disabled={recapDisabled}
          title={recapTitle}
          aria-label={`Play recap for ${session.name || session.id}`}
        >
          <Clapperboard className="h-4 w-4" />Recap
        </Button>
        <div className="flex-1" />
        <IconButton icon={<Pencil className="h-3.5 w-3.5" />} label="Rename" onClick={() => setEditingName(true)} disabled={renaming} className="h-8 w-8" />
        <IconButton
          icon={<Tv className="h-3.5 w-3.5" />}
          label="Open on the TV display"
          onClick={() => { captureEvent("tv_view_opened", {}); window.open(`/campaign/${campaignId}/session/${session.id}/tv`, "_blank"); }}
          className="h-8 w-8"
        />
        <IconButton
          icon={<Trash2 className="h-3.5 w-3.5" />}
          label="Delete session"
          onClick={() => onDelete(session)}
          className="h-8 w-8 text-state-error hover:bg-state-error/10"
        />
      </div>
    </div>
  );
}
