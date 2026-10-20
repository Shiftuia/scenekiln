import type { LogEntry, SceneAnalysis, SessionStateSnapshot } from "./types.js";
import { IndexedDbChunkStore, type ChunkStore } from "./chunk-store.js";
import { call } from "./api.js";
import { computeUploadRetryDelay, MAX_AUTO_RETRIES } from "../components/session/session-transport-logic.js";

export type ChunkStatus = "PENDING" | "TRANSCRIBING" | "ANALYZING" | "GENERATING_IMAGE" | "DONE" | "FAILED";

export interface UploadItem {
  localId: string;
  blob: Blob;
  contentType: string;
  campaignId: string;
  sessionId: string;
  status: "pending" | "uploading" | "failed";
  error?: string;
  /** Number of failed attempts so far (0 = never failed). */
  attempts: number;
  /** Set while an automatic retry is scheduled; absent once auto-retries are exhausted (needs a manual click). */
  nextRetryAt?: number;
}

export type MicLevelTone = "quiet" | "normal" | "over";

export interface MicLevelReading {
  pct: number;
  peakPct: number;
  tone: MicLevelTone;
}

export interface RecordingEngineState {
  /** Feedback line shown in the Live pane — ported verbatim from $('sessionFeedback'). */
  feedback: string;
  /** True once a real MediaRecorder session is live (mirrors `!!mediaRecorder`). */
  hasRecorder: boolean;
  isPaused: boolean;
  micLevelPct: number;
  micStatus: "Mic off" | "Live" | "Meter unavailable";
  /** Device id of the mic feeding the active MediaRecorder (MediaStreamTrack.getSettings().deviceId), null when nothing is recording — compared against a session's rollcall deviceId by RollcallBlock (§4). */
  currentDeviceId: string | null;
  pausedSeconds: number;
  chunkElapsedSeconds: number;
  chunkDurationSeconds: number;
  pendingUploads: UploadItem[];
  recordingStarting: boolean;
}

export interface RecordingEngineCallbacks {
  onChange: (state: RecordingEngineState) => void;
  /** Called after the server confirms/records a state transition so the caller can re-render from `/api/state`. */
  onServerState: (state: SessionStateSnapshot) => void;
  getLatestState: () => SessionStateSnapshot | null;
}

const HEARTBEAT_MS = 5000;
// Backoff schedule (5s, 10s, 20s, 40s, then manual-only) lives in computeUploadRetryDelay,
// shared with session-transport-logic.test.ts so the test exercises the real retry math.

/**
 * Mic level range/dynamics tuned for a DM speaking into one mic at table
 * distance (task notes §2): -50dB (near silence) to -10dB (loud/close)
 * maps to 0-100%, above that clips at 100. Attack is fast (follow rises
 * immediately) so the meter feels live; release is slow (~300ms time
 * constant) so it doesn't flicker to 0 between syllables/breaths.
 */
const MIC_DB_FLOOR = -50;
const MIC_DB_CEILING = -10;
const MIC_RELEASE_TIME_CONSTANT_MS = 300;
const MIC_PEAK_HOLD_MS = 1000;
const MIC_QUIET_THRESHOLD_PCT = 8;
const MIC_OVER_THRESHOLD_PCT = 92;

function rmsToDb(rms: number): number {
  return 20 * Math.log10(Math.max(rms, 1e-6));
}

function dbToPercent(db: number): number {
  return Math.max(0, Math.min(100, ((db - MIC_DB_FLOOR) / (MIC_DB_CEILING - MIC_DB_FLOOR)) * 100));
}

/** Fast attack (jumps straight to a louder target), exponential release toward a quieter one. */
function smoothMicLevel(previousPct: number, targetPct: number, elapsedMs: number): number {
  if (targetPct >= previousPct) return targetPct;
  const alpha = 1 - Math.exp(-Math.max(0, elapsedMs) / MIC_RELEASE_TIME_CONSTANT_MS);
  return previousPct + (targetPct - previousPct) * alpha;
}

function toneForMicPercent(pct: number): MicLevelTone {
  if (pct >= MIC_OVER_THRESHOLD_PCT) return "over";
  if (pct <= MIC_QUIET_THRESHOLD_PCT) return "quiet";
  return "normal";
}

/**
 * Owns MediaRecorder, mic-level meter, chunk-cut timer, heartbeat and the
 * upload queue — ported near-verbatim from public/control/index.html's
 * module-level recording logic (see task 3 completion comment for the
 * behaviour-preservation rationale). Deliberately NOT a React component:
 * timing/retry/chunking behaviour must not shift just because the UI moved.
 */
export class RecordingEngine {
  private mediaStream: MediaStream | null = null;
  private mediaRecorder: MediaRecorder | null = null;
  private recordedChunksBuf: Blob[] = [];
  private chunkCutTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private cutInFlight = false;
  private localSegmentStartedAt: number | null = null;
  private localChunkUiTimer: ReturnType<typeof setInterval> | null = null;
  private isPaused = false;
  private pausedElapsedMs = 0;
  private localPauseStartedAt: number | null = null;
  private pausedIndicatorTimer: ReturnType<typeof setInterval> | null = null;
  private chunkCutArmedAt: number | null = null;
  private chunkCutRemainingMs = 0;
  private recorderTransition: Promise<void> = Promise.resolve();

  private micAudioContext: AudioContext | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private micAnalyser: AnalyserNode | null = null;
  private micAnimation: number | null = null;

  private pendingUploads: UploadItem[] = [];
  private uploadInFlight = false;
  private micLost = false;
  private reconciling = false;
  private recordingSession: { campaignId: string; sessionId: string } | null = null;
  private recordingStarting = false;

  private feedback = "";
  private micLevelPct = 0;
  private micStatus: RecordingEngineState["micStatus"] = "Mic off";
  private currentDeviceId: string | null = null;

  private chunkStore: ChunkStore;

  constructor(
    private cb: RecordingEngineCallbacks,
    chunkStore?: ChunkStore,
  ) {
    this.chunkStore = chunkStore ?? new IndexedDbChunkStore();
    void this.resumeStoredUploads();
  }

  /** Reloads any chunk left behind by a tab reload/crash before the server confirmed it (F1). */
  private async resumeStoredUploads() {
    const stored = await this.chunkStore.list();
    if (stored.length === 0) return;
    for (const item of stored) {
      this.pendingUploads.push({
        localId: item.localId,
        blob: item.blob,
        contentType: item.contentType,
        campaignId: item.campaignId,
        sessionId: item.sessionId,
        status: "pending",
        attempts: 0,
      });
    }
    this.setFeedback(`Resuming upload of ${stored.length} chunk${stored.length === 1 ? "" : "s"} from before the reload…`);
    void this.processUploadQueue();
  }

  getState(): RecordingEngineState {
    const latest = this.cb.getLatestState();
    return {
      feedback: this.feedback,
      hasRecorder: !!this.mediaRecorder,
      isPaused: this.isPaused,
      micLevelPct: this.micLevelPct,
      micStatus: this.micStatus,
      currentDeviceId: this.currentDeviceId,
      pausedSeconds: this.isPaused && this.localPauseStartedAt !== null ? Math.floor((Date.now() - this.localPauseStartedAt) / 1000) : 0,
      chunkElapsedSeconds: this.localSegmentStartedAt
        ? Math.floor((Date.now() - this.localSegmentStartedAt) / 1000)
        : latest?.currentChunkElapsedSeconds ?? 0,
      chunkDurationSeconds: latest?.chunkDurationSeconds ?? 0,
      pendingUploads: this.pendingUploads.slice(),
      recordingStarting: this.recordingStarting,
    };
  }

  private emit() {
    this.cb.onChange(this.getState());
  }

  private setFeedback(text: string) {
    this.feedback = text;
    this.emit();
  }

  private withRecorderLock<T>(fn: () => Promise<T> | T): Promise<T> {
    const run = this.recorderTransition.then(fn, fn) as Promise<T>;
    this.recorderTransition = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Mirrors selectAndRecord(): select/continue the session, then open the mic. */
  async selectAndRecord(selectSession: () => Promise<{ ok?: boolean } | null>, expectedSessionId: string, opts?: { resumeInterrupted?: boolean }) {
    if (this.recordingStarting || this.mediaRecorder) return;
    this.recordingStarting = true;
    this.emit();
    this.setFeedback(opts?.resumeInterrupted ? "Resuming recording…" : "Opening microphone…");
    try {
      const result = await selectSession();
      if (!result || result.ok === false) return;
      await this.beginBrowserRecordingForActiveSession(expectedSessionId, opts);
    } catch (err) {
      this.setFeedback("Could not start recording: " + (err as Error).message);
    } finally {
      this.recordingStarting = false;
      this.emit();
    }
  }

  private async beginBrowserRecordingForActiveSession(expectedSessionId?: string, opts?: { resumeInterrupted?: boolean }) {
    const latestBeforeStart = this.cb.getLatestState();
    const campaignId = latestBeforeStart?.campaignId;
    if (!campaignId) throw new Error("No active session");
    const state: SessionStateSnapshot = await fetch(`/api/state?campaignId=${encodeURIComponent(campaignId)}`).then((r) => r.json());
    if (!state.sessionId || !state.campaignId) throw new Error("No active session");
    if (expectedSessionId && state.sessionId !== expectedSessionId) throw new Error("The active session changed. Select Continue again.");
    // UX-B1: a Resume click is specifically the case where the server
    // reports `recording: true` and this tab has no recorder of its own —
    // that IS the state being resumed, not a conflicting tab. The ordinary
    // Record path still refuses `state.recording` so a second device can't
    // steal an active session out from under the one actually capturing it.
    if (state.recording && !opts?.resumeInterrupted) throw new Error("Recording is already active in another tab or device.");
    this.cb.onServerState(state);
    this.recordingSession = { campaignId: state.campaignId, sessionId: state.sessionId };
    if (!window.MediaRecorder || !navigator.mediaDevices) {
      this.setFeedback(
        window.isSecureContext
          ? "This browser does not support MediaRecorder — cannot record audio here."
          : "Microphone access requires a secure context (https://, or http://localhost). This page is loaded over plain HTTP on " +
              location.hostname +
              ", so the browser blocks it. Open this page over https:// instead.",
      );
      this.recordingSession = null;
      return;
    }
    try {
      this.mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const audioTrack = this.mediaStream.getAudioTracks()[0];
      this.currentDeviceId = audioTrack?.getSettings().deviceId ?? null;
      for (const track of this.mediaStream.getAudioTracks()) {
        track.onended = () => void this.handleCaptureLost("Microphone disconnected. Click Record to try again.");
        track.onmute = () => this.setFeedback("Microphone muted or lost signal — check the input device.");
      }
      this.startRecorderSegment();
      void this.startMicMeter(this.mediaStream);
      this.scheduleChunkCut(state.chunkDurationSeconds || 600);
      this.heartbeatTimer = setInterval(() => {
        fetch(`/api/campaigns/${state.campaignId}/session/recording/heartbeat`, { method: "POST" }).catch(() => {});
      }, HEARTBEAT_MS);
      await call(`/api/campaigns/${state.campaignId}/sessions/${state.sessionId}/recording/start`);
      this.setFeedback("Recording live.");
      this.cb.onServerState({ ...state, recording: true, status: "RECORDING" });
    } catch (err) {
      this.setFeedback("Could not start recording: " + (err as Error).message);
      await this.stopBrowserRecording();
    }
  }

  private pickRecorderMimeType(): string {
    const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/ogg"];
    for (const type of candidates) if (window.MediaRecorder && MediaRecorder.isTypeSupported(type)) return type;
    return "";
  }

  private startRecorderSegment() {
    this.recordedChunksBuf = [];
    const mimeType = this.pickRecorderMimeType();
    this.mediaRecorder = mimeType ? new MediaRecorder(this.mediaStream!, { mimeType }) : new MediaRecorder(this.mediaStream!);
    this.mediaRecorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) this.recordedChunksBuf.push(e.data);
    };
    this.mediaRecorder.onerror = () => void this.handleCaptureLost("Recording error: the microphone/recorder stopped unexpectedly. Click Record to try again.");
    this.mediaRecorder.start();
    this.localSegmentStartedAt = Date.now();
    this.startLocalChunkUiTimer();
  }

  private startLocalChunkUiTimer() {
    if (this.localChunkUiTimer) clearInterval(this.localChunkUiTimer);
    this.localChunkUiTimer = setInterval(() => this.emit(), 1000);
    this.emit();
  }
  private stopLocalChunkUiTimer() {
    if (this.localChunkUiTimer) clearInterval(this.localChunkUiTimer);
    this.localChunkUiTimer = null;
    this.localSegmentStartedAt = null;
  }

  private scheduleChunkCut(seconds: number) {
    if (this.chunkCutTimer) clearTimeout(this.chunkCutTimer);
    if (seconds > 0) {
      this.chunkCutArmedAt = Date.now();
      this.chunkCutRemainingMs = seconds * 1000;
      this.chunkCutTimer = setTimeout(() => void this.cutChunkNow(), seconds * 1000);
    } else {
      this.chunkCutArmedAt = null;
      this.chunkCutRemainingMs = 0;
    }
  }

  async cutChunkNow() {
    if (!this.mediaRecorder || this.isPaused || this.cutInFlight) return;
    this.cutInFlight = true;
    let captureLostMessage: string | null = null;
    try {
      await this.withRecorderLock(async () => {
        if (!this.mediaRecorder || this.isPaused) return;
        if (this.mediaRecorder.state !== "recording") {
          captureLostMessage = "Recording stopped unexpectedly. Click Record to try again.";
          return;
        }
        const finishedType = this.mediaRecorder.mimeType;
        const stopped = new Promise<void>((resolve) => {
          this.mediaRecorder!.onstop = () => resolve();
        });
        this.mediaRecorder.stop();
        await stopped;
        const blob = new Blob(this.recordedChunksBuf, { type: finishedType || "audio/webm" });
        if (this.mediaStream) {
          this.startRecorderSegment();
          const latest = this.cb.getLatestState();
          this.scheduleChunkCut(latest?.chunkDurationSeconds || 600);
        }
        this.uploadChunkBlob(blob);
      });
    } finally {
      this.cutInFlight = false;
    }
    if (captureLostMessage) await this.handleCaptureLost(captureLostMessage);
  }

  private uploadChunkBlob(blob: Blob) {
    if (!this.recordingSession || blob.size === 0) return;
    const item: UploadItem = {
      localId: "local-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8),
      blob,
      contentType: blob.type || "audio/webm",
      campaignId: this.recordingSession.campaignId,
      sessionId: this.recordingSession.sessionId,
      status: "pending",
      attempts: 0,
    };
    void this.chunkStore.save({
      localId: item.localId,
      campaignId: item.campaignId,
      sessionId: item.sessionId,
      blob: item.blob,
      contentType: item.contentType,
      savedAt: Date.now(),
    }).then((saved) => {
      if (!saved) this.setFeedback("Warning: local storage is full — this chunk is not saved offline; keep the tab open until it uploads.");
    });
    this.pendingUploads.push(item);
    this.emit();
    void this.processUploadQueue();
  }

  private async processUploadQueue() {
    if (this.uploadInFlight) return;
    this.uploadInFlight = true;
    try {
      while (true) {
        const item = this.pendingUploads.find((entry, idx) => {
          if (entry.status !== "pending") return false;
          // Hold chunk in queue if an earlier chunk for the same session is uploading
          // or is waiting in retry backoff (nextRetryAt is set), preserving chronological order (PIPE-01).
          const hasBlockingPredecessor = this.pendingUploads
            .slice(0, idx)
            .some((prev) => prev.sessionId === entry.sessionId && (prev.status === "uploading" || (prev.status === "failed" && prev.nextRetryAt !== undefined)));
          return !hasBlockingPredecessor;
        });
        if (!item) break;
        item.status = "uploading";
        this.emit();
        try {
          const res = await fetch(`/api/campaigns/${item.campaignId}/sessions/${item.sessionId}/chunks`, {
            method: "POST",
            headers: { "Content-Type": item.contentType, "X-Chunk-Local-Id": item.localId },
            body: item.blob,
          });
          if (!res.ok) {
            const body = await res.json().catch(() => ({}));
            // 410 (session gone — deleted, or ended past lateChunkWindowMinutes) is
            // terminal: unlike every other failure, retrying can never succeed, so
            // this chunk must be dropped from the queue/IndexedDB instead of being
            // scheduled for auto-retry like a transient network/5xx error.
            if (res.status === 410) {
              this.pendingUploads = this.pendingUploads.filter((p) => p !== item);
              void this.chunkStore.remove(item.localId);
              this.setFeedback(`Recording chunk for session "${item.sessionId}" was rejected — the session is closed/deleted.`);
              this.emit();
              continue;
            }
            if (res.status === 400 || res.status === 401 || res.status === 403 || res.status === 413) {
              item.status = "failed";
              item.error = body.error || `Upload failed (${res.status})`;
              item.attempts += 1;
              item.nextRetryAt = undefined;
              this.setFeedback(`Chunk upload rejected by server (${res.status}), cannot be retried automatically: ` + item.error);
              this.emit();
              continue;
            }
            throw new Error(body.error || `Upload failed (${res.status})`);
          }
          this.pendingUploads = this.pendingUploads.filter((p) => p !== item);
          void this.chunkStore.remove(item.localId);
          const success = await res.json().catch(() => ({}));
          // lateSessionId is only set when the chunk landed in a superseded/ended
          // session rather than item.sessionId — see index.ts's uploadChunk.
          if (success && success.lateSessionId) {
            this.setFeedback(`Recording chunk was appended to the previous session "${success.lateSessionId}".`);
          }
        } catch (err) {
          item.status = "failed";
          item.error = (err as Error).message;
          item.attempts += 1;
          const delayMs = computeUploadRetryDelay(item.attempts);
          if (delayMs !== null) {
            item.nextRetryAt = Date.now() + delayMs;
            this.setFeedback(
              `Chunk upload failed, retrying in ${Math.round(delayMs / 1000)}s (attempt ${item.attempts}/${MAX_AUTO_RETRIES}): ` + item.error,
            );
            setTimeout(() => this.retryOne(item), delayMs);
          } else {
            item.nextRetryAt = undefined;
            this.setFeedback(`Chunk upload failed after ${MAX_AUTO_RETRIES} attempts, kept for manual retry: ` + item.error);
          }
        }
        this.emit();
      }
    } finally {
      this.uploadInFlight = false;
    }
  }

  /** Re-arms one item that a scheduled auto-retry timer fired for (idempotent: no-op if it already left the queue or was retried another way). */
  private retryOne(item: UploadItem) {
    if (!this.pendingUploads.includes(item) || item.status !== "failed") return;
    item.status = "pending";
    item.nextRetryAt = undefined;
    this.emit();
    void this.processUploadQueue();
  }

  retryFailedUploads() {
    for (const item of this.pendingUploads) {
      if (item.status === "failed") {
        item.status = "pending";
        item.nextRetryAt = undefined;
      }
    }
    this.emit();
    void this.processUploadQueue();
  }

  private micLevelListeners = new Set<(reading: MicLevelReading) => void>();
  private micSmoothedPct = 0;
  private micPeakPct = 0;
  private micPeakHeldAt = 0;

  /**
   * Subscribes to per-frame mic-level readings without going through
   * setState/emit — the meter runs at rAF rate (~60/s) and driving that
   * through React state on every frame was the actual cause of the
   * dropped-frame/render-storm complaint (task notes §3). Consumers should
   * mutate the DOM directly from the callback (see MicLevelMeter).
   */
  subscribeMicLevel(listener: (reading: MicLevelReading) => void): () => void {
    this.micLevelListeners.add(listener);
    return () => this.micLevelListeners.delete(listener);
  }

  private setMicLevelBar(pct: number) {
    this.micLevelPct = Math.max(0, Math.min(100, pct));
  }

  private stopMicMeter() {
    if (this.micAnimation !== null) cancelAnimationFrame(this.micAnimation);
    this.micAnimation = null;
    if (this.micSource) this.micSource.disconnect();
    if (this.micAnalyser) this.micAnalyser.disconnect();
    if (this.micAudioContext) this.micAudioContext.close().catch(() => {});
    this.micSource = this.micAnalyser = this.micAudioContext = null;
    this.micSmoothedPct = 0;
    this.micPeakPct = 0;
    this.micPeakHeldAt = 0;
    this.setMicLevelBar(0);
    this.micStatus = "Mic off";
    for (const listener of this.micLevelListeners) listener({ pct: 0, peakPct: 0, tone: "quiet" });
  }

  private async startMicMeter(stream: MediaStream) {
    this.stopMicMeter();
    try {
      const AudioContextCtor = window.AudioContext || (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      this.micAudioContext = new AudioContextCtor();
      this.micSource = this.micAudioContext.createMediaStreamSource(stream);
      this.micAnalyser = this.micAudioContext.createAnalyser();
      this.micAnalyser.fftSize = 2048;
      this.micSource.connect(this.micAnalyser);
      const context = this.micAudioContext;
      await context.resume();
      if (this.micAudioContext !== context) return;
      const samples = new Float32Array(this.micAnalyser.fftSize);
      this.micStatus = "Live";
      this.emit();
      let lastFrameAt = performance.now();
      const draw = () => {
        if (!this.micAnalyser) return;
        const now = performance.now();
        const elapsedMs = now - lastFrameAt;
        lastFrameAt = now;
        this.micAnalyser.getFloatTimeDomainData(samples);
        const rms = Math.sqrt(samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length);
        const targetPct = dbToPercent(rmsToDb(rms));
        this.micSmoothedPct = smoothMicLevel(this.micSmoothedPct, targetPct, elapsedMs);
        if (this.micSmoothedPct >= this.micPeakPct) {
          this.micPeakPct = this.micSmoothedPct;
          this.micPeakHeldAt = now;
        } else if (now - this.micPeakHeldAt > MIC_PEAK_HOLD_MS) {
          this.micPeakPct = this.micSmoothedPct;
        }
        this.setMicLevelBar(this.micSmoothedPct);
        const reading: MicLevelReading = { pct: this.micSmoothedPct, peakPct: this.micPeakPct, tone: toneForMicPercent(this.micSmoothedPct) };
        for (const listener of this.micLevelListeners) listener(reading);
        this.micAnimation = requestAnimationFrame(draw);
      };
      draw();
    } catch {
      this.stopMicMeter();
      this.micStatus = "Meter unavailable";
      this.emit();
    }
  }

  private async handleCaptureLost(message: string) {
    if (this.micLost) return;
    this.micLost = true;
    try {
      this.setFeedback(message);
      const campaignId = this.recordingSession?.campaignId;
      await this.stopBrowserRecording();
      if (campaignId) await call_ignoreErrors(`/api/campaigns/${campaignId}/session/stop`);
    } finally {
      this.micLost = false;
    }
  }

  /** Mirrors shouldReconcileLostRecording/reconcileLostRecording: server says not-recording but we still hold a live recorder. */
  shouldReconcile(serverState: SessionStateSnapshot): boolean {
    return (
      !serverState.recording &&
      !!this.mediaRecorder &&
      !this.recordingStarting &&
      !this.micLost &&
      (!this.recordingSession || serverState.campaignId === this.recordingSession.campaignId)
    );
  }
  async reconcileLostRecording() {
    if (this.reconciling) return;
    this.reconciling = true;
    try {
      await this.stopBrowserRecording();
      this.setFeedback("Recording stopped remotely (or the connection to the server was lost). Click Record to resume.");
    } finally {
      this.reconciling = false;
    }
  }

  async pauseRecordingClick() {
    if (!this.mediaRecorder || this.isPaused || this.mediaRecorder.state !== "recording") return;
    await this.withRecorderLock(async () => {
      if (!this.mediaRecorder || this.mediaRecorder.state !== "recording") return;
      try {
        this.mediaRecorder.pause();
      } catch (err) {
        this.setFeedback("Could not pause: " + (err as Error).message);
        return;
      }
      for (const track of this.mediaStream ? this.mediaStream.getAudioTracks() : []) track.enabled = false;
      this.stopMicMeter();
      if (this.chunkCutArmedAt !== null) this.chunkCutRemainingMs = Math.max(0, this.chunkCutRemainingMs - (Date.now() - this.chunkCutArmedAt));
      if (this.chunkCutTimer) clearTimeout(this.chunkCutTimer);
      this.chunkCutTimer = null;
      this.chunkCutArmedAt = null;
      this.pausedElapsedMs = this.localSegmentStartedAt ? Date.now() - this.localSegmentStartedAt : 0;
      this.stopLocalChunkUiTimer();
      this.isPaused = true;
      this.localPauseStartedAt = Date.now();
      this.startPausedIndicator();
      try {
        await call(`/api/campaigns/${this.recordingSession?.campaignId}/session/recording/pause`);
        this.setFeedback("Paused. No audio is being captured or submitted.");
      } catch (err) {
        this.setFeedback("Could not pause: " + (err as Error).message);
      }
    });
    this.emit();
  }

  async resumeRecordingClick() {
    if (!this.isPaused) return;
    await this.withRecorderLock(async () => {
      if (!this.isPaused) return;
      if (!this.mediaRecorder || this.mediaRecorder.state === "inactive") {
        this.isPaused = false;
        this.localPauseStartedAt = null;
        this.stopPausedIndicator();
        const campaignId = this.recordingSession?.campaignId;
        await this.stopBrowserRecordingInner();
        this.setFeedback("Recording stopped while paused, click Record to continue.");
        if (campaignId) await call_ignoreErrors(`/api/campaigns/${campaignId}/session/stop`);
        return;
      }
      try {
        this.mediaRecorder.resume();
      } catch (err) {
        this.setFeedback("Could not resume: " + (err as Error).message);
        return;
      }
      for (const track of this.mediaStream ? this.mediaStream.getAudioTracks() : []) track.enabled = true;
      void this.startMicMeter(this.mediaStream!);
      this.isPaused = false;
      this.localPauseStartedAt = null;
      this.stopPausedIndicator();
      this.localSegmentStartedAt = Date.now() - this.pausedElapsedMs;
      this.startLocalChunkUiTimer();
      const latest = this.cb.getLatestState();
      const remainingSeconds = this.chunkCutRemainingMs > 0 ? this.chunkCutRemainingMs / 1000 : latest?.chunkDurationSeconds || 600;
      this.scheduleChunkCut(remainingSeconds);
      try {
        await call(`/api/campaigns/${this.recordingSession?.campaignId}/session/recording/resume`);
        this.setFeedback("Recording live.");
      } catch (err) {
        this.setFeedback("Could not resume: " + (err as Error).message);
      }
    });
    this.emit();
  }

  private startPausedIndicator() {
    this.stopPausedIndicator();
    this.emit();
    this.pausedIndicatorTimer = setInterval(() => this.emit(), 1000);
  }
  private stopPausedIndicator() {
    if (this.pausedIndicatorTimer) clearInterval(this.pausedIndicatorTimer);
    this.pausedIndicatorTimer = null;
  }

  async stopBrowserRecording() {
    this.stopMicMeter();
    this.stopLocalChunkUiTimer();
    this.stopPausedIndicator();
    this.isPaused = false;
    this.localPauseStartedAt = null;
    if (this.chunkCutTimer) clearTimeout(this.chunkCutTimer);
    this.chunkCutTimer = null;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    await this.withRecorderLock(() => this.stopBrowserRecordingInner());
    this.emit();
  }

  private async stopBrowserRecordingInner() {
    let finalBlob: Blob | null = null;
    if (this.mediaRecorder) {
      const recorder = this.mediaRecorder;
      this.mediaRecorder = null;
      if (recorder.state !== "inactive") {
        const stopped = new Promise<void>((resolve) => {
          recorder.onstop = () => resolve();
        });
        recorder.stop();
        await stopped;
      }
      finalBlob = new Blob(this.recordedChunksBuf, { type: recorder.mimeType || "audio/webm" });
    }
    if (this.mediaStream) {
      this.mediaStream.getTracks().forEach((t) => t.stop());
      this.mediaStream = null;
    }
    this.currentDeviceId = null;
    if (finalBlob && finalBlob.size > 0) this.uploadChunkBlob(finalBlob);
    this.recordingSession = null;
  }

  cutChunkClick() {
    if (!this.mediaRecorder || this.isPaused) return;
    void this.cutChunkNow();
  }

  /** Drops any chunks still queued offline for a deleted session (arch-7 card: cleanup on session delete). */
  clearStoredChunksForSession(sessionId: string) {
    void this.chunkStore.clearForSession(sessionId);
    this.pendingUploads = this.pendingUploads.filter((p) => p.sessionId !== sessionId);
    this.emit();
  }

  /**
   * Formerly sent a pagehide beacon to /session/stop. Deprecated/no-op:
   * pagehide fires on normal page reloads and navigations; the server-side
   * session-watchdog 20s grace period and DISCONNECTED state handle tab
   * departure without prematurely ending recording with "stopped by DM".
   */
  installPageHideHandler() {
    return () => {};
  }
}

function call_ignoreErrors(url: string): Promise<void> {
  return fetch(url, { method: "POST" })
    .then(() => undefined)
    .catch(() => undefined);
}

export type { LogEntry, SceneAnalysis };
