import { Circle, Pause, Play, Scissors, Square } from "lucide-react";
import { Badge, Button, IconButton, Tooltip } from "../ui/index.js";
import { cn } from "../../lib/cn.js";
import type { SessionStateSnapshot } from "../../lib/types.js";
import type { RecordingEngine, RecordingEngineState } from "../../lib/recording-engine.js";
import { MicLevelMeter } from "./MicLevelMeter.js";
import { sessionLabel, transportAvailability } from "./session-transport-logic.js";

function fmt(sec: number) {
  const m = Math.floor(sec / 60).toString().padStart(2, "0");
  const s = Math.floor(sec % 60).toString().padStart(2, "0");
  return `${m}:${s}`;
}

const BADGE_TONE: Record<string, "success" | "ember" | "error" | "neutral"> = {
  RECORDING: "success",
  READY: "success",
  COMPLETE: "success",
  TRANSCRIBING: "ember",
  ANALYZING: "ember",
  GENERATING_IMAGE: "ember",
  PROCESSING: "ember",
  PAUSED: "ember",
  ERROR: "error",
  FAILED: "error",
  STOPPED: "neutral",
};

interface TransportBarProps {
  state: SessionStateSnapshot | null;
  engine: RecordingEngineState;
  engineInstance: RecordingEngine;
  onRecord: () => void;
  onResume: () => void;
  onStop: () => void;
  onPauseResume: () => void;
  onCut: () => void;
  onStartNewSession: () => void;
  failureSummary: string | null;
}

/**
 * Discipline zone (task 2 §4): always visible, unambiguous state, colour
 * reserved for meaning, no decorative motion. Behaviour ported verbatim from
 * the old #recordBtn/#pauseBtn/#stopBtn/#cutBtn wiring and updateActionAvailability().
 */
export function TransportBar({ state, engine, engineInstance, onRecord, onResume, onStop, onPauseResume, onCut, onStartNewSession, failureSummary }: TransportBarProps) {
  const label = sessionLabel(state);
  const hasActiveSession = !!state?.sessionId;
  const currentlyRecording = engine.hasRecorder && !!state?.recording;
  const isPaused = state?.status === "PAUSED";

  if (!hasActiveSession) {
    return (
      <div className="flex flex-wrap items-center gap-3 rounded-lg border border-surface-4 bg-surface-2 p-3">
        <span className="text-sm text-text-muted">No session is active.</span>
        <Button variant="primary" onClick={onStartNewSession}>Start a new session</Button>
      </div>
    );
  }

  const { recordDisabled, stopDisabled, cutDisabled, pauseDisabled, interrupted } = transportAvailability({
    recordingStarting: engine.recordingStarting,
    hasActiveSession,
    isRecording: !!state?.recording,
    hasRecorder: engine.hasRecorder,
    isPaused,
  });

  return (
    <div className="flex flex-wrap items-center gap-4 rounded-lg border border-surface-4 bg-surface-2 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="record"
          className={cn("h-12 min-w-36 text-base", !currentlyRecording && "bg-accent text-ink-950 hover:bg-accent-strong hover:shadow-glow-gold")}
          onClick={interrupted ? onResume : onRecord}
          disabled={recordDisabled}
        >
          <Circle className="h-4 w-4 fill-current" /> {interrupted ? "Resume recording" : state?.recording ? "Recording" : "Record"}
        </Button>
        <IconButton
          icon={isPaused ? <Play className="h-5 w-5" /> : <Pause className="h-5 w-5" />}
          label={isPaused ? "Resume" : "Pause"}
          className="h-11 w-11"
          onClick={onPauseResume}
          disabled={pauseDisabled}
        />
        <IconButton icon={<Square className="h-5 w-5" />} label="Stop" className="h-11 w-11" onClick={onStop} disabled={stopDisabled} />
        <Tooltip content="Submits the audio recorded so far and keeps recording — does not stop or discard anything">
          <IconButton icon={<Scissors className="h-5 w-5" />} label="Cut chunk" className="h-11 w-11" onClick={onCut} disabled={cutDisabled} />
        </Tooltip>
        <Badge tone={interrupted ? "error" : BADGE_TONE[label] ?? "neutral"}>{interrupted ? "INTERRUPTED" : label}</Badge>
        {failureSummary && (
          <span role="status" className="inline-flex items-center gap-1 text-xs font-semibold text-state-error">
            ⚠ {failureSummary}
          </span>
        )}
      </div>

      <div className="hidden sm:block h-8 w-px bg-surface-4" />

      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2 text-xs text-text-muted">
        {interrupted ? (
          <span role="status" className="min-w-0 shrink overflow-hidden text-ellipsis whitespace-nowrap font-semibold text-state-error">
            Recording interrupted (tab was closed or refreshed) — press Resume recording to continue this session.
          </span>
        ) : (
          <>
            <span className={cn("min-w-0 shrink overflow-hidden text-ellipsis whitespace-nowrap inline-flex items-center gap-1 font-semibold", currentlyRecording && "text-state-recording")}>
              {isPaused ? "‖ Paused" : currentlyRecording ? "● REC" : "○ Not recording"}
            </span>
            <MicLevelMeter engine={engineInstance} />
            <span className="min-w-0 shrink overflow-hidden text-ellipsis whitespace-nowrap">{engine.micStatus}</span>
            <span className="ml-2 shrink-0 font-mono text-text-primary">
              {fmt(engine.chunkElapsedSeconds)} / {fmt(engine.chunkDurationSeconds)}
            </span>
          </>
        )}
      </div>
    </div>
  );
}
