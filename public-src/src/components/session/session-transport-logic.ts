import type { SessionStateSnapshot } from "../../lib/types.js";

export function sessionLabel(state: SessionStateSnapshot | null): string {
  if (!state) return "STOPPED";
  if (!state.recording && state.status !== "ERROR") return "STOPPED";
  if (["TRANSCRIBING", "ANALYZING", "GENERATING_IMAGE"].includes(state.status)) return "PROCESSING";
  return state.status;
}

export interface TransportAvailabilityParams {
  recordingStarting: boolean;
  hasActiveSession: boolean;
  isRecording: boolean;
  hasRecorder: boolean;
  isPaused: boolean;
}

export function transportAvailability(params: TransportAvailabilityParams) {
  // The server believing a session is recording and this tab holding the
  // live MediaRecorder are two separate facts — a tab close/refresh loses
  // the latter while the server (correctly) keeps the former until the
  // heartbeat watchdog or a manual Stop ends it. "Actually capturing here"
  // requires both; isRecording alone used to disable Record even when
  // nothing was capturing in this tab (UX-B1).
  const recordingLiveHere = params.isRecording && params.hasRecorder;
  // Server says recording, this tab has no recorder: the interrupted state
  // (UX-B1) — Record must stay enabled so it can drive the resume path.
  const interrupted = params.isRecording && !params.hasRecorder;
  const recordDisabled = params.recordingStarting || !params.hasActiveSession || recordingLiveHere;
  const stopDisabled = params.recordingStarting || !(params.isRecording || params.hasRecorder);
  const cutDisabled = params.recordingStarting || !recordingLiveHere || params.isPaused;
  const pauseDisabled = params.recordingStarting || !recordingLiveHere;
  return { recordDisabled, stopDisabled, cutDisabled, pauseDisabled, interrupted };
}

export function isConnectionStale(lastEventAt: number, now = Date.now(), thresholdSeconds = 30): boolean {
  if (!lastEventAt) return false;
  return (now - lastEventAt) / 1000 > thresholdSeconds;
}

export const AUTO_RETRY_BASE_MS = 5000;
export const MAX_AUTO_RETRIES = 4;

export function computeUploadRetryDelay(attempt: number, baseMs = AUTO_RETRY_BASE_MS, maxRetries = MAX_AUTO_RETRIES): number | null {
  if (attempt < 1 || attempt >= maxRetries) return null;
  return baseMs * 2 ** (attempt - 1);
}
