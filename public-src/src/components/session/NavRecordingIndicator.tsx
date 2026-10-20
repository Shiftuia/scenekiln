import { Pause, Play, Square } from "lucide-react";
import { NavLink } from "react-router-dom";
import { cn } from "../../lib/cn.js";
import type { RecordingEngineState } from "../../lib/recording-engine.js";
import type { SessionStateSnapshot } from "../../lib/types.js";

function fmt(sec: number) {
  const m = Math.floor(sec / 60).toString().padStart(2, "0");
  const s = Math.floor(sec % 60).toString().padStart(2, "0");
  return `${m}:${s}`;
}

interface NavRecordingIndicatorProps {
  state: SessionStateSnapshot | null;
  engine: RecordingEngineState;
  onPauseResume: () => void;
  onStop: () => void;
}

/**
 * Compact recording status shown in the nav bar on every tab, per the card:
 * now that the RecordingEngine lives above <Routes>, a DM on Facts/Settings
 * has no other way to see (or stop) a session that's still running. Clicking
 * the indicator itself (not the buttons) jumps to /session for the full
 * transport bar; on narrow screens only the dot + timer show.
 */
export function NavRecordingIndicator({ state, engine, onPauseResume, onStop }: NavRecordingIndicatorProps) {
  const currentlyRecording = engine.hasRecorder && !!state?.recording;
  if (!currentlyRecording && !engine.hasRecorder) return null;
  const isPaused = state?.status === "PAUSED";
  const statusLabel = isPaused ? "Paused" : engine.pendingUploads.length > 0 ? `Uploading ${engine.pendingUploads.length}` : "Recording";

  return (
    <div className="ml-2 flex items-center gap-2 rounded-full border border-surface-4 bg-surface-2 px-2.5 py-1 text-xs">
      <NavLink to="/session" className="flex items-center gap-1.5 text-text-primary hover:text-accent-strong">
        <span className={cn("h-2 w-2 rounded-full", isPaused ? "bg-state-paused" : "bg-state-recording animate-pulse")} />
        <span className="font-mono">{fmt(engine.chunkElapsedSeconds)}</span>
        <span className="hidden sm:inline">{statusLabel}</span>
      </NavLink>
      <div className="hidden items-center gap-1 sm:flex">
        <button
          type="button"
          aria-label={isPaused ? "Resume" : "Pause"}
          title={isPaused ? "Resume" : "Pause"}
          onClick={onPauseResume}
          className="inline-flex h-6 w-6 items-center justify-center rounded text-text-muted hover:bg-surface-3 hover:text-accent-strong"
        >
          {isPaused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
        </button>
        <button
          type="button"
          aria-label="Stop"
          title="Stop"
          onClick={onStop}
          className="inline-flex h-6 w-6 items-center justify-center rounded text-text-muted hover:bg-surface-3 hover:text-state-error"
        >
          <Square className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}
