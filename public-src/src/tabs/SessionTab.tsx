import { useEffect, useMemo, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { Maximize2 } from "lucide-react";
import { Panel, Section, ImageViewer } from "../components/ui/index.js";
import { useSessions } from "../hooks/useSessions.js";
import { useVisualReadiness } from "../hooks/useVisualReadiness.js";
import { useRecordingSession } from "../context/RecordingSessionContext.js";
import { useSettings } from "../hooks/useSettings.js";
import { call, getJson, methodJson } from "../lib/api.js";
import type { SessionSummary } from "../lib/types.js";
import { CampaignSelector } from "../components/session/CampaignSelector.js";
import { ConnectionIndicator } from "../components/session/ConnectionIndicator.js";
import { PartyStrip } from "../components/session/PartyStrip.js";
import { TransportBar } from "../components/session/TransportBar.js";
import { ChunkList } from "../components/session/ChunkList.js";
import { ChunkDetail } from "../components/session/ChunkDetail.js";
import { UploadQueueBanner } from "../components/session/UploadQueueBanner.js";
import { SessionLifecycleBanner } from "../components/session/SessionLifecycleBanner.js";
import { ActivityLog } from "../components/session/ActivityLog.js";
import { RollcallBlock } from "../components/session/RollcallBlock.js";
import { SessionMetaCard } from "../components/session/SessionMetaCard.js";
import { SessionList } from "../components/session/SessionList.js";
import { SessionInspector } from "../components/session/SessionInspector.js";
import { DeleteSessionDialog } from "../components/session/DeleteSessionDialog.js";
import { NewSessionForm } from "../components/session/NewSessionForm.js";
import { VisualReadinessBanner } from "../components/session/VisualReadinessBanner.js";
import { RecapPlayer } from "../components/session/RecapPlayer.js";
import { ConsentDialog } from "../components/session/ConsentDialog.js";
import { captureEvent } from "../lib/analytics.js";

/** Ported from unresolvedFailureSummary(). */
function unresolvedFailureSummary(chunks: { status: string; id: string; error?: string }[] | undefined): string | null {
  const failed = (chunks || []).filter((c) => c.status === "FAILED");
  if (failed.length === 0) return null;
  const latest = failed[failed.length - 1];
  return `${failed.length} unresolved failure${failed.length === 1 ? "" : "s"} — latest: ${latest.id} (${(latest.error || "failed").slice(0, 60)})`;
}

/**
 * Live recording console. Port of public/control/index.html — behaviour
 * kept as close to verbatim as React allows (see task 3 completion comment);
 * only the visual layer changed against task 2's dark-arcane system.
 */
export default function SessionTab() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const {
    campaigns,
    currentCampaignId,
    currentCampaign,
    selectCampaign,
    createCampaign,
    serverState,
    setServerState,
    connStatus,
    subscribeEvents,
    engine,
    engineState,
    stopRecording,
    togglePauseResume,
  } = useRecordingSession();
  const { sessions, refresh: refreshSessions, connectionLost } = useSessions(currentCampaignId);
  const { readiness, retryVisuals } = useVisualReadiness(currentCampaignId, subscribeEvents);
  const { settings } = useSettings();

  const [selectedChunkId, setSelectedChunkId] = useState<string | null>(null);
  const [retryingIds, setRetryingIds] = useState<Set<string>>(new Set());
  const [inspecting, setInspecting] = useState<SessionSummary | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<SessionSummary | null>(null);
  const [recapTarget, setRecapTarget] = useState<SessionSummary | null>(null);
  const [sceneViewerOpen, setSceneViewerOpen] = useState(false);
  const [consentPending, setConsentPending] = useState<{ name: string; description: string; carryoverContext: string } | null>(null);
  const [newSessionOpen, setNewSessionOpen] = useState(false);
  const [stylePresetLabels, setStylePresetLabels] = useState<Record<string, string>>({});

  useEffect(() => {
    void getJson<{ id: string; label: string }[]>("/api/style-presets")
      .then((presets) => setStylePresetLabels(Object.fromEntries(presets.map((p) => [p.id, p.label]))))
      .catch(() => setStylePresetLabels({}));
  }, []);
  function stylePresetLabel(id: string): string {
    return stylePresetLabels[id] ?? id;
  }

  const currentImageUrl = serverState?.currentImageUrl;
  // Bust the cache once per underlying URL change, not on every render (see task notes).
  const bustedSceneUrl = useMemo(() => (currentImageUrl ? `${currentImageUrl}?t=${Date.now()}` : null), [currentImageUrl]);

  useEffect(() => {
    if (currentImageUrl) captureEvent("scene_image_generated", {});
  }, [currentImageUrl]);

  // Deep link (?campaign=&session=&chunk=) — select campaign, session, and chunk on navigation.
  useEffect(() => {
    const campaign = params.get("campaign");
    const sessionParam = params.get("session");
    const chunk = params.get("chunk");
    if (campaign && campaign !== currentCampaignId) void selectCampaign(campaign);
    if (chunk) setSelectedChunkId(chunk);
    if (sessionParam) {
      const targetSession = sessions.find((s) => s.id === sessionParam);
      if (targetSession) {
        setInspecting(targetSession);
      }
    }
  }, [params, currentCampaignId, sessions]);

  useEffect(() => {
    if (serverState) void refreshSessions();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverState?.status, serverState?.recording]);

  const failureSummary = useMemo(() => unresolvedFailureSummary(serverState?.chunks), [serverState?.chunks]);

  // F toggles fullscreen for the current scene image; scoped to this view, cleaned up on unmount.
  useEffect(() => {
    if (!bustedSceneUrl) return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable)) return;
      if (e.key.toLowerCase() === "f") setSceneViewerOpen(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [bustedSceneUrl]);

  async function handleRecord() {
    if (!serverState?.sessionId) return;
    await engine.selectAndRecord(async () => ({ ok: true }), serverState.sessionId);
    await refreshSessions();
    captureEvent("session_recording_started", { edition: settings?.deploymentMode ?? "unknown" });
  }
  /**
   * UX-B1: server still reports `recording: true` but this tab holds no
   * MediaRecorder (tab was closed/refreshed mid-session) — resume goes
   * through the exact same start path as a fresh Record click. The server
   * already treats a reconnecting client's "recording started" announcement
   * as a legitimate (re-)arm rather than a duplicate (see
   * RecordingController.beginRecording's doc comment), so this continues
   * the same session/chunk sequence instead of creating a new one.
   */
  async function handleResume() {
    if (!serverState?.sessionId) return;
    await engine.selectAndRecord(async () => ({ ok: true }), serverState.sessionId, { resumeInterrupted: true });
    await refreshSessions();
  }
  function handleCut() {
    if (!engineState.hasRecorder) {
      window.alert("Recording is active from a different browser tab or device — use its Cut/Stop controls instead.");
      return;
    }
    engine.cutChunkClick();
  }
  /**
   * The watchdog-driven PAUSED prompt ("Looks like the game has ended.
   * Continue / Stop") hits the same server endpoints the manual pause/resume
   * transport controls use — the DM's browser tab may not even hold the live
   * MediaRecorder (e.g. after a restart), so this bypasses engine state and
   * talks to the server directly like handleContinue()/handleStop() do.
   */
  async function handleLifecycleContinue() {
    if (!currentCampaignId) return;
    await call(`/api/campaigns/${currentCampaignId}/session/recording/resume`);
    setServerState(await getJson(`/api/state?campaignId=${encodeURIComponent(currentCampaignId)}`));
  }
  async function handleLifecycleStop() {
    if (!currentCampaignId) return;
    await stopRecording();
    setServerState(await getJson(`/api/state?campaignId=${encodeURIComponent(currentCampaignId)}`));
  }

  async function handleCreateSession(name: string, description: string, carryoverContext: string) {
    if (!currentCampaignId) return;
    const consent = await getJson<{ confirmed: boolean }>(`/api/campaigns/${currentCampaignId}/consent`);
    if (!consent.confirmed) {
      setConsentPending({ name, description, carryoverContext });
      return;
    }
    await startSession(name, description, carryoverContext);
  }

  async function startSession(name: string, description: string, carryoverContext: string) {
    if (!currentCampaignId) return;
    const result = await call(`/api/campaigns/${currentCampaignId}/sessions/start`, {
      name: name || undefined,
      initialDescription: description || undefined,
      carryoverContext,
    });
    if (!result || result.ok === false) return;
    setServerState(await getJson(`/api/state?campaignId=${encodeURIComponent(currentCampaignId)}`));
    await refreshSessions();
  }

  async function handleConsentConfirm() {
    if (!currentCampaignId || !consentPending) return;
    await methodJson("POST", `/api/campaigns/${currentCampaignId}/consent`);
    const pending = consentPending;
    setConsentPending(null);
    await startSession(pending.name, pending.description, pending.carryoverContext);
  }

  async function handleContinue(sessionId: string) {
    if (!currentCampaignId || engineState.recordingStarting || engineState.hasRecorder) return;
    const result = await call(`/api/campaigns/${currentCampaignId}/sessions/${sessionId}/continue`);
    if (!result || result.ok === false) return;
    setServerState(await getJson(`/api/state?campaignId=${encodeURIComponent(currentCampaignId)}`));
    await refreshSessions();
  }

  async function handleRetryChunk(chunkId: string) {
    if (retryingIds.has(chunkId) || !currentCampaignId) return;
    setRetryingIds((prev) => new Set(prev).add(chunkId));
    try {
      await methodJson("POST", `/api/campaigns/${currentCampaignId}/chunks/${chunkId}/retry`);
    } catch (err) {
      // A role (403) or paid-calls-disabled (400) rejection must reach the
      // DM, not vanish silently — the button's own disabled state already
      // covers the common "paid calls off" case, but a stale page or a
      // non-owner clicking through still needs to see why it failed.
      window.alert(err instanceof Error ? err.message : "Could not retry this segment.");
    } finally {
      setRetryingIds((prev) => {
        const next = new Set(prev);
        next.delete(chunkId);
        return next;
      });
    }
  }

  async function handleDeleteConfirm() {
    if (!deleteTarget || !currentCampaignId) return;
    const response = await fetch(`/api/campaigns/${encodeURIComponent(currentCampaignId)}/sessions/${encodeURIComponent(deleteTarget.id)}`, { method: "DELETE" });
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new Error(body.error || "Could not delete the session. Please retry.");
    }
    engine.clearStoredChunksForSession(deleteTarget.id);
    setDeleteTarget(null);
    const state = await fetch(`/api/state?campaignId=${encodeURIComponent(currentCampaignId)}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    if (state) setServerState(state);
    await refreshSessions();
  }

  const hasActiveSession = !!(serverState?.sessionId && serverState.campaignId === currentCampaignId);
  const mismatchedCampaignName = serverState?.campaignId && serverState.campaignId !== currentCampaignId ? campaigns.find((c) => c.id === serverState.campaignId)?.name : null;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <CampaignSelector campaigns={campaigns} currentCampaignId={currentCampaignId} onSelect={(id) => void selectCampaign(id)} onCreate={createCampaign} />
        <div className="flex min-w-0 flex-1 items-center gap-3 sm:flex-none">
          <ConnectionIndicator status={connStatus} />
          <div className="min-w-0 flex-1">
            <PartyStrip campaign={currentCampaign} onSelect={() => navigate("/settings")} />
          </div>
        </div>
      </div>

      <TransportBar
        state={serverState}
        engine={engineState}
        engineInstance={engine}
        onRecord={() => void handleRecord()}
        onResume={() => void handleResume()}
        onStop={() => void stopRecording()}
        onPauseResume={() => void togglePauseResume()}
        onCut={handleCut}
        onStartNewSession={() => setNewSessionOpen(true)}
        failureSummary={failureSummary}
      />
      {hasActiveSession && serverState?.stylePresetId && (
        <p className="text-xs font-semibold text-state-paused">
          Session style: {stylePresetLabel(serverState.stylePresetId)} (differs from the campaign)
        </p>
      )}
      {engineState.feedback && <p className="text-sm text-state-success">{engineState.feedback}</p>}
      {mismatchedCampaignName && (
        <Panel className="border-state-paused/50 p-3 text-sm text-state-paused">
          The active session belongs to "{mismatchedCampaignName}", not the campaign shown above. Switch the campaign selector to manage its details, or use Stop from here.
        </Panel>
      )}
      <UploadQueueBanner items={engineState.pendingUploads} onRetry={() => engine.retryFailedUploads()} />
      <SessionLifecycleBanner state={serverState} onContinue={() => void handleLifecycleContinue()} onStop={() => void handleLifecycleStop()} hasRecorder={engineState.hasRecorder} />
      {hasActiveSession && serverState?.sessionId && currentCampaignId && (
        <RollcallBlock
          campaignId={currentCampaignId}
          sessionId={serverState.sessionId}
          currentDeviceId={engineState.currentDeviceId}
          chunks={serverState.chunks}
          consecutiveFailuresBannerThreshold={settings?.rollcallConsecutiveFailuresBanner}
        />
      )}
      {(serverState?.recording || engineState.hasRecorder) && (
        <p className="text-xs text-text-faint">
          Keep this tab open while recording — closing or sleeping the device can lose audio that has not uploaded yet. Stop always submits the final segment first.
        </p>
      )}

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
        {/* ---------- Live session ---------- */}
        <div className="space-y-3 xl:col-span-2">
          <Section title="Current scene" defaultOpen>
            {bustedSceneUrl && (
              <button
                type="button"
                onClick={() => setSceneViewerOpen(true)}
                className="group relative mb-2 block w-full"
              >
                <img src={bustedSceneUrl} alt="Current scene" className="mx-auto max-h-[60vh] w-full h-auto rounded-lg border border-surface-5 bg-surface-0 object-contain" />
                <span className="absolute right-2 top-2 flex h-7 w-7 items-center justify-center rounded-md bg-ink-950/60 text-text-primary opacity-90 transition-opacity group-hover:opacity-100">
                  <Maximize2 className="h-4 w-4" />
                </span>
              </button>
            )}
            <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-text-muted">
              {serverState?.currentScene
                ? `Location: ${serverState.currentScene.location}\n${serverState.currentScene.description}\n\nCharacters: ${serverState.currentScene.characters_present
                    .map((c) => c.name)
                    .join(", ")}\nKey elements: ${(serverState.currentScene.important_visual_elements || []).join(", ")}`
                : "—"}
            </pre>
          </Section>

          <Section title="Session segments" defaultOpen>
            <ChunkList chunks={serverState?.chunks ?? []} retryingIds={retryingIds} onSelect={setSelectedChunkId} onRetry={(id) => void handleRetryChunk(id)} paidCallsEnabled={settings?.paidCallsEnabled ?? false} />
            <div className="mt-3">
              <ChunkDetail campaignId={currentCampaignId} chunkId={selectedChunkId} />
            </div>
          </Section>

          {hasActiveSession && serverState && <SessionMetaCard state={serverState} campaign={currentCampaign} onSaved={() => void refreshSessions()} />}

          <Section title="Last summary">
            <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-text-muted">{serverState?.lastSummary || "—"}</pre>
          </Section>

          {(serverState?.errors?.length ?? 0) > 0 && (
            <Section title="Errors" badgeCount={serverState!.errors.length} defaultOpen>
              <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-state-error">{serverState!.errors.join("\n")}</pre>
            </Section>
          )}

          <ActivityLog logs={serverState?.logs ?? []} />
        </div>

        {/* ---------- Sessions ---------- */}
        <div className="space-y-3">
          <VisualReadinessBanner
            readiness={readiness}
            isOwner={readiness?.myRole === "owner"}
            paidCallsEnabled={settings?.paidCallsEnabled ?? false}
            onRetry={() => void retryVisuals().catch((err) => window.alert(err instanceof Error ? err.message : "Could not retry character appearances."))}
          />
          {currentCampaignId && (
            <NewSessionForm
              onCreate={handleCreateSession}
              open={newSessionOpen}
              onOpenChange={setNewSessionOpen}
              suggestedCarryover={sessions.find((s) => s.carryover)?.carryover}
            />
          )}
          {currentCampaignId && sessions[0] && !serverState?.recording && <Panel className="p-3">
            <button className="text-sm text-accent-strong underline" onClick={() => navigate(`/facts?review=${encodeURIComponent(sessions[0].id)}`)}>Review facts from this session</button>
          </Panel>}
          {connectionLost && <p role="status" className="text-xs text-text-faint">No connection, retrying…</p>}
          <SessionList
            sessions={sessions}
            activeSessionId={serverState?.sessionId}
            campaignId={currentCampaignId ?? ""}
            recordingBusy={engineState.recordingStarting || !!serverState?.recording}
            onContinue={(id) => void handleContinue(id)}
            onInspect={setInspecting}
            onRecap={setRecapTarget}
            onDelete={setDeleteTarget}
            onRenamed={() => void refreshSessions()}
          />
          {inspecting && currentCampaignId && (
            <SessionInspector
              campaignId={currentCampaignId}
              session={inspecting}
              initialChunkId={params.get("session") === inspecting.id ? params.get("chunk") : null}
              recordingBusy={engineState.recordingStarting || !!serverState?.recording}
              onContinue={(id) => void handleContinue(id)}
            />
          )}
        </div>
      </div>

      {recapTarget && currentCampaignId && (
        <RecapPlayer campaignId={currentCampaignId} sessionId={recapTarget.id} sessionLabel={recapTarget.name || recapTarget.id} onClose={() => setRecapTarget(null)} />
      )}

      {deleteTarget && (
        <DeleteSessionDialog
          open={!!deleteTarget}
          campaignId={currentCampaignId ?? ""}
          sessionId={deleteTarget.id}
          sessionLabel={deleteTarget.name || deleteTarget.id}
          onClose={() => setDeleteTarget(null)}
          onConfirm={handleDeleteConfirm}
        />
      )}

      {consentPending && (
        <ConsentDialog open={!!consentPending} onClose={() => setConsentPending(null)} onConfirm={handleConsentConfirm} />
      )}

      {bustedSceneUrl && (
        <ImageViewer
          images={[bustedSceneUrl]}
          index={0}
          open={sceneViewerOpen}
          onClose={() => setSceneViewerOpen(false)}
          onIndexChange={() => {}}
          alt="Current scene"
        />
      )}
    </div>
  );
}
