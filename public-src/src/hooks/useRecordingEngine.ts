import { useEffect, useRef, useState } from "react";
import { RecordingEngine, type RecordingEngineState } from "../lib/recording-engine.js";
import type { SessionStateSnapshot } from "../lib/types.js";

/**
 * Bridges the non-React RecordingEngine into component state. Called once
 * from RecordingSessionProvider, which sits above <Routes> in App.tsx — the
 * engine instance now lives for the whole app session, not per-tab, so
 * switching between Session/Facts/Settings never tears down a live
 * MediaRecorder or upload queue.
 */
export function useRecordingEngine(
  serverState: SessionStateSnapshot | null,
  onServerState: (state: SessionStateSnapshot) => void,
) {
  const serverStateRef = useRef(serverState);
  serverStateRef.current = serverState;

  const [engineState, setEngineState] = useState<RecordingEngineState>({
    feedback: "",
    hasRecorder: false,
    isPaused: false,
    micLevelPct: 0,
    micStatus: "Mic off",
    currentDeviceId: null,
    pausedSeconds: 0,
    chunkElapsedSeconds: 0,
    chunkDurationSeconds: 0,
    pendingUploads: [],
    recordingStarting: false,
  });

  const engineRef = useRef<RecordingEngine | null>(null);
  if (!engineRef.current) {
    engineRef.current = new RecordingEngine({
      onChange: setEngineState,
      onServerState,
      getLatestState: () => serverStateRef.current,
    });
  }

  useEffect(() => {
    const engine = engineRef.current!;
    const uninstall = engine.installPageHideHandler();
    return uninstall;
  }, []);

  useEffect(() => {
    const engine = engineRef.current!;
    if (serverState && engine.shouldReconcile(serverState)) void engine.reconcileLostRecording();
  }, [serverState]);

  useEffect(() => {
    const dirty = engineState.pendingUploads.length > 0 || engineState.hasRecorder;
    const handler = (e: BeforeUnloadEvent) => {
      if (dirty) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [engineState.pendingUploads.length, engineState.hasRecorder]);

  return { engine: engineRef.current, engineState };
}
