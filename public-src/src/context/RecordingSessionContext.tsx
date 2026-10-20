import { createContext, useContext, useMemo, type ReactNode } from "react";
import { useCampaigns } from "../hooks/useCampaigns.js";
import { useSessionEvents, type ConnStatus } from "../hooks/useSessionEvents.js";
import { useRecordingEngine } from "../hooks/useRecordingEngine.js";
import { call } from "../lib/api.js";
import { captureEvent } from "../lib/analytics.js";
import type { RecordingEngine, RecordingEngineState } from "../lib/recording-engine.js";
import type { Campaign, CampaignSummary, SessionStateSnapshot } from "../lib/types.js";

interface RecordingSessionContextValue {
  campaigns: CampaignSummary[];
  currentCampaignId: string | null;
  currentCampaign: Campaign | null;
  campaignsLoading: boolean;
  selectCampaign: (id: string) => Promise<void>;
  createCampaign: (name: string) => Promise<unknown>;
  refreshCurrentCampaign: () => Promise<void>;
  reloadCampaigns: () => Promise<void>;
  serverState: SessionStateSnapshot | null;
  setServerState: (state: SessionStateSnapshot) => void;
  connStatus: ConnStatus;
  /** Named /events events off the tab's single shared stream (audit INT-05). */
  subscribeEvents: (type: string, cb: (event: MessageEvent) => void) => () => void;
  engine: RecordingEngine;
  engineState: RecordingEngineState;
  /** Shared by TransportBar and the nav-bar mini-indicator so both drive the same recorder. */
  stopRecording: () => Promise<void>;
  togglePauseResume: () => Promise<void>;
}

const RecordingSessionContext = createContext<RecordingSessionContextValue | null>(null);

/**
 * Owns campaign selection, the live-session SSE connection, and the single
 * RecordingEngine instance for the app's whole lifetime. Must sit above
 * <Routes> in App.tsx: SessionTab, FactsTab and SettingsTab only subscribe
 * to it, so switching tabs never tears down an in-progress MediaRecorder or
 * upload queue (that used to live inside SessionTab and died on unmount).
 */
export function RecordingSessionProvider({ children }: { children: ReactNode }) {
  const {
    campaigns,
    currentCampaignId,
    currentCampaign,
    loading: campaignsLoading,
    selectCampaign,
    createCampaign,
    refreshCurrentCampaign,
    reloadCampaigns,
  } = useCampaigns();
  const { state: serverState, setState: setServerState, connStatus, subscribe: subscribeEvents } = useSessionEvents(currentCampaignId);
  const { engine, engineState } = useRecordingEngine(serverState, setServerState);

  async function stopRecording() {
    await engine.stopBrowserRecording();
    if (currentCampaignId) await call(`/api/campaigns/${currentCampaignId}/session/stop`);
    captureEvent("session_recording_stopped", {});
  }

  async function togglePauseResume() {
    if (!engine.getState().hasRecorder) {
      window.alert("Recording is active from a different browser tab or device — use its Pause/Resume controls instead.");
      return;
    }
    if (serverState?.status === "PAUSED") await engine.resumeRecordingClick();
    else await engine.pauseRecordingClick();
  }

  const value = useMemo<RecordingSessionContextValue>(
    () => ({
      campaigns,
      currentCampaignId,
      currentCampaign,
      campaignsLoading,
      selectCampaign,
      createCampaign,
      refreshCurrentCampaign,
      reloadCampaigns,
      serverState,
      setServerState,
      connStatus,
      subscribeEvents,
      engine,
      engineState,
      stopRecording,
      togglePauseResume,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [campaigns, currentCampaignId, currentCampaign, campaignsLoading, serverState, connStatus, engine, engineState, subscribeEvents],
  );

  return <RecordingSessionContext.Provider value={value}>{children}</RecordingSessionContext.Provider>;
}

export function useRecordingSession(): RecordingSessionContextValue {
  const ctx = useContext(RecordingSessionContext);
  if (!ctx) throw new Error("useRecordingSession must be used within RecordingSessionProvider");
  return ctx;
}
