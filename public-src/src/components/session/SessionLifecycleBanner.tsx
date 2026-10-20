import { Banner, Button } from "../ui/index.js";
import type { SessionStateSnapshot } from "../../lib/types.js";

interface SessionLifecycleBannerProps {
  state: SessionStateSnapshot | null;
  onContinue: () => void;
  onStop: () => void;
  /** This tab's own MediaRecorder presence (see session-transport-logic.ts's `hasRecorder`) — distinguishes "this very tab lost its connection" from "this is a fresh tab reopened after the one that was recording died" (UX-B1). */
  hasRecorder: boolean;
}

/**
 * Session-lifecycle card, step 4: surfaces two states the DB-backed
 * session-watchdog job (src/jobs/session-watchdog-job.ts, gated by
 * SESSION_LIFECYCLE_ENABLED) can put a session into, distinct from the
 * DM's own manual pause/stop:
 *
 * - `lifecycle === "DISCONNECTED"`: the server hasn't heard a heartbeat from
 *   this browser tab in a while (still within the watchdog's grace window
 *   before it's treated as a real stop) — "No connection to the browser".
 * - `lifecycle === "PAUSED"`: the watchdog auto-paused a forgotten recording
 *   after a silence/off-topic streak (see step 5's auto-pause rule) — offers
 *   Continue (resumeRecording) / Stop, same endpoints the manual transport
 *   controls already use.
 *
 * Both fields are optional and absent whenever SESSION_LIFECYCLE_ENABLED is
 * off server-side (or nothing unusual is happening) — this component must
 * render nothing in that case, same truthy-guard convention as
 * UploadQueueBanner. Not rendered in TV mode (public/tv is a separate
 * vanilla-JS page that never reads this field at all).
 */
export function SessionLifecycleBanner({ state, onContinue, onStop, hasRecorder }: SessionLifecycleBannerProps) {
  if (!state?.lifecycle || state.lifecycle === "ACTIVE" || state.lifecycle === "ENDED") return null;

  // UX-B1: DISCONNECTED with no recorder in this tab is TransportBar's
  // "Recording interrupted" state, not a dropped-connection blip in a tab
  // that's still trying — rendering both here and there would put two
  // different, contradictory messages on screen for the same fact (the
  // session timing defect). Defer to TransportBar; only speak up here
  // for a tab that still holds the recorder and is genuinely reconnecting.
  if (state.lifecycle === "DISCONNECTED") {
    if (!hasRecorder) return null;
    return (
      <Banner tone="warning">
        No connection to the browser — recording keeps its slot for a few minutes in case this is a dropped connection, not a real stop.
      </Banner>
    );
  }

  // lifecycle === "PAUSED": the watchdog, not the DM, paused this session.
  return (
    <Banner tone="warning">
      <span className="flex flex-wrap items-center gap-3">
        <span>Looks like the game has ended. Continue / Stop?</span>
        <span className="flex gap-2">
          <Button variant="secondary" onClick={onContinue}>Continue</Button>
          <Button variant="secondary" onClick={onStop}>Stop</Button>
        </span>
      </span>
    </Banner>
  );
}
