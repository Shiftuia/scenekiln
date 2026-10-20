import assert from "node:assert/strict";
import { test } from "node:test";
import {
  sessionLabel,
  transportAvailability,
  isConnectionStale,
  computeUploadRetryDelay,
} from "./session-transport-logic.js";
import type { SessionStateSnapshot } from "../../lib/types.js";

test("sessionLabel correctly derives transport state labels including PROCESSING and ERROR preservation", () => {
  assert.equal(sessionLabel(null), "STOPPED", "null state defaults to STOPPED");

  function makeSnapshot(overrides: Partial<SessionStateSnapshot>): SessionStateSnapshot {
    return {
      sessionId: "s1",
      recording: false,
      status: "READY",
      queueDepth: 0,
      chunks: [],
      logs: [],
      currentChunkElapsedSeconds: 0,
      chunkDurationSeconds: 600,
      imageGenStatus: "IDLE",
      errors: [],
      ...overrides,
    };
  }

  const stoppedReady = makeSnapshot({ recording: false, status: "READY" });
  assert.equal(sessionLabel(stoppedReady), "STOPPED", "non-recording session with non-error status is STOPPED");

  const stoppedError = makeSnapshot({ recording: false, status: "ERROR" });
  assert.equal(sessionLabel(stoppedError), "ERROR", "stopped session with ERROR status preserves ERROR for visibility");

  for (const status of ["TRANSCRIBING", "ANALYZING", "GENERATING_IMAGE"] as const) {
    const processing = makeSnapshot({ recording: true, status, queueDepth: 1 });
    assert.equal(sessionLabel(processing), "PROCESSING", `${status} collapses into user-facing PROCESSING`);
  }

  const recording = makeSnapshot({ recording: true, status: "RECORDING" });
  assert.equal(sessionLabel(recording), "RECORDING");

  const paused = makeSnapshot({ recording: true, status: "PAUSED" });
  assert.equal(sessionLabel(paused), "PAUSED");
});

test("transportAvailability gates buttons based on recording state, active session, and pause status", () => {
  // 1. While recording is starting, every transport button is locked
  const starting = transportAvailability({
    recordingStarting: true,
    hasActiveSession: true,
    isRecording: false,
    hasRecorder: false,
    isPaused: false,
  });
  assert.equal(starting.recordDisabled, true);
  assert.equal(starting.stopDisabled, true);
  assert.equal(starting.cutDisabled, true);
  assert.equal(starting.pauseDisabled, true);

  // 2. Idle state with active session: only Record is enabled
  const idle = transportAvailability({
    recordingStarting: false,
    hasActiveSession: true,
    isRecording: false,
    hasRecorder: false,
    isPaused: false,
  });
  assert.equal(idle.recordDisabled, false, "can start recording");
  assert.equal(idle.stopDisabled, true, "cannot stop when not recording");
  assert.equal(idle.cutDisabled, true, "cannot cut when not recording");
  assert.equal(idle.pauseDisabled, true, "cannot pause when not recording");

  // 3. Live recording: record disabled, stop/cut/pause enabled
  const live = transportAvailability({
    recordingStarting: false,
    hasActiveSession: true,
    isRecording: true,
    hasRecorder: true,
    isPaused: false,
  });
  assert.equal(live.recordDisabled, true, "already recording");
  assert.equal(live.stopDisabled, false, "can stop");
  assert.equal(live.cutDisabled, false, "can cut active recording");
  assert.equal(live.pauseDisabled, false, "can pause active recording");

  // 4. Paused recording: cut is disabled (cannot cut while paused)
  const paused = transportAvailability({
    recordingStarting: false,
    hasActiveSession: true,
    isRecording: true,
    hasRecorder: true,
    isPaused: true,
  });
  assert.equal(paused.recordDisabled, true);
  assert.equal(paused.stopDisabled, false);
  assert.equal(paused.cutDisabled, true, "cut is blocked while recording is paused");
  assert.equal(paused.pauseDisabled, false, "resume is allowed");

  // 5. Lost recording reconciliation (browser still holds recorder after server stopped): stop enabled to clean up
  const orphaned = transportAvailability({
    recordingStarting: false,
    hasActiveSession: true,
    isRecording: false,
    hasRecorder: true,
    isPaused: false,
  });
  assert.equal(orphaned.stopDisabled, false, "allows stopping lingering browser recorder");

  // 6. UX-B1: server still says recording but this tab has no recorder (tab
  // was closed/refreshed and reopened) — Record must become the resume
  // affordance (enabled), Cut/Pause stay disabled (nothing local to act on),
  // Stop remains available so the GM can still end the session outright.
  const interruptedAvailability = transportAvailability({
    recordingStarting: false,
    hasActiveSession: true,
    isRecording: true,
    hasRecorder: false,
    isPaused: false,
  });
  assert.equal(interruptedAvailability.interrupted, true, "flags the interrupted state");
  assert.equal(interruptedAvailability.recordDisabled, false, "Record is re-enabled to drive Resume");
  assert.equal(interruptedAvailability.cutDisabled, true, "no local recorder to cut");
  assert.equal(interruptedAvailability.pauseDisabled, true, "no local recorder to pause");
  assert.equal(interruptedAvailability.stopDisabled, false, "Stop still ends the session server-side");
});

test("isConnectionStale triggers when no SSE event was received for over 30 seconds", () => {
  const now = 1_000_000;
  assert.equal(isConnectionStale(0, now), false, "uninitialized timestamp is not stale");
  assert.equal(isConnectionStale(now - 10_000, now), false, "10s age is within live window");
  assert.equal(isConnectionStale(now - 30_000, now), false, "exactly 30s is not stale");
  assert.equal(isConnectionStale(now - 30_001, now), true, "30.001s exceeds 30s threshold and reports stale");
  assert.equal(isConnectionStale(now - 15_000, now, 10), true, "respects custom threshold");
});

test("computeUploadRetryDelay schedules capped exponential backoff up to 4 attempts", () => {
  assert.equal(computeUploadRetryDelay(0), null, "attempt 0 is invalid");
  assert.equal(computeUploadRetryDelay(1), 5_000, "attempt 1 starts at 5s base");
  assert.equal(computeUploadRetryDelay(2), 10_000, "attempt 2 doubles to 10s");
  assert.equal(computeUploadRetryDelay(3), 20_000, "attempt 3 doubles to 20s");
  assert.equal(computeUploadRetryDelay(4), null, "attempt 4 exhausts auto-retries, requires manual retry");
  assert.equal(computeUploadRetryDelay(5), null, "subsequent attempts remain manual");
});
