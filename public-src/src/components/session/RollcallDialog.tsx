import { useEffect, useRef, useState } from "react";
import { Badge, Button, Modal } from "../ui/index.js";
import type { RollcallCharacterStatus, RollcallVerificationProblem } from "../../lib/types.js";

const ROLLCALL_STEP_SECONDS = 15;
/** Below this, a recording is almost certainly an accidental tap, not the actual phrase — reject client-side before spending an upload, no paid call involved (§4). */
const MIN_SAMPLE_SECONDS = 2;

function fmt(sec: number) {
  const m = Math.floor(sec / 60).toString().padStart(2, "0");
  const s = Math.floor(sec % 60).toString().padStart(2, "0");
  return `${m}:${s}`;
}

function pickMimeType(): string {
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/ogg"];
  for (const type of candidates) if (window.MediaRecorder && MediaRecorder.isTypeSupported(type)) return type;
  return "";
}

interface RollcallDialogProps {
  open: boolean;
  campaignId: string;
  sessionId: string;
  characters: RollcallCharacterStatus[];
  /** Start here instead of at the top of the list — the summary screen's per-person "Redo" action. */
  startIndex?: number;
  onClose: () => void;
  onDone: () => void;
}

type StepResult = "recorded" | "skipped";

/**
 * Ported from openRollcallDialog()/showRollcallStep() in public/control/index.html
 * (ADR 0002). Walks the roster one person at a time, each
 * capped at ROLLCALL_STEP_SECONDS with an early "Next"; the overall limit
 * (people × 15s) is enforced implicitly since each step already auto-advances
 * on its own timeout. Copy stays neutral — no "character"/"player"/"session"
 * wording, per the card's D&D-jargon-free requirement.
 */
export function RollcallDialog({ open, campaignId, sessionId, characters, startIndex, onClose, onDone }: RollcallDialogProps) {
  const [stepIndex, setStepIndex] = useState(startIndex ?? 0);
  const [results, setResults] = useState<Map<string, StepResult>>(new Map());
  const [phase, setPhase] = useState<"steps" | "summary">("steps");
  const [remaining, setRemaining] = useState(ROLLCALL_STEP_SECONDS);
  const [recording, setRecording] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [nextEnabled, setNextEnabled] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [verificationResult, setVerificationResult] = useState<{
    verified: "ok" | "partial" | "unverified" | "failed";
    summary?: string;
    problems?: RollcallVerificationProblem[];
    message?: string;
  } | null>(null);

  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const deadlineRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const redoOneRef = useRef<string | null>(null);
  /** Active microphone device info from MediaStreamTrack.getSettings() — sent with each upload so the server can detect device mismatches (§4). */
  const deviceRef = useRef<{ deviceId?: string; deviceLabel?: string }>({});

  function stopTimer() {
    if (timerRef.current) clearInterval(timerRef.current);
    timerRef.current = null;
  }

  function stopRecording(commit: boolean) {
    stopTimer();
    if (recorderRef.current && recorderRef.current.state === "recording") {
      if (!commit) recorderRef.current.onstop = null;
      recorderRef.current.stop();
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    recorderRef.current = null;
    setRecording(false);
  }

  useEffect(() => {
    if (!open) return;
    setStepIndex(startIndex ?? 0);
    setResults(new Map());
    redoOneRef.current = startIndex !== undefined ? characters[startIndex]?.id ?? null : null;
    setPhase("steps");
    setFeedback("");
    setNextEnabled(false);
    setVerifying(false);
    setVerificationResult(null);
    setRemaining(ROLLCALL_STEP_SECONDS);
    return () => stopRecording(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!open || phase !== "steps") return;
    stopRecording(false);
    setFeedback("");
    setNextEnabled(false);
    setRemaining(ROLLCALL_STEP_SECONDS);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stepIndex, phase]);

  async function uploadSample(blob: Blob) {
    const speaker = characters[stepIndex];
    if (!speaker) return;
    const durationSeconds = Math.min(ROLLCALL_STEP_SECONDS, Math.round((Date.now() - (deadlineRef.current - ROLLCALL_STEP_SECONDS * 1000)) / 1000));
    if (durationSeconds < MIN_SAMPLE_SECONDS) {
      setResults((prev) => new Map(prev).set(speaker.id, "skipped"));
      setFeedback("Too short, please read the whole phrase.");
      setNextEnabled(true);
      return;
    }
    setFeedback("Uploading…");
    try {
      const params = new URLSearchParams({ durationSeconds: String(durationSeconds) });
      if (deviceRef.current.deviceId) params.set("deviceId", deviceRef.current.deviceId);
      if (deviceRef.current.deviceLabel) params.set("deviceLabel", deviceRef.current.deviceLabel);
      const res = await fetch(`/api/campaigns/${campaignId}/sessions/${sessionId}/rollcall/${speaker.id}?${params}`, {
        method: "POST",
        headers: { "Content-Type": blob.type || "audio/webm" },
        body: blob,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.ok === false) throw new Error(data.error || `Upload failed (${res.status})`);
      setResults((prev) => new Map(prev).set(speaker.id, "recorded"));
      setFeedback("Recorded.");
      setNextEnabled(true);
    } catch (err) {
      setResults((prev) => new Map(prev).set(speaker.id, "skipped"));
      setFeedback("Could not save this recording: " + (err as Error).message);
      setNextEnabled(true);
    }
  }

  async function startRecording() {
    if (!window.MediaRecorder || !navigator.mediaDevices) {
      setFeedback("This browser cannot record audio here.");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      // Capture device info for tracking (§4)
      const audioTrack = stream.getAudioTracks()[0];
      if (audioTrack) {
        const settings = audioTrack.getSettings();
        deviceRef.current = { deviceId: settings.deviceId, deviceLabel: audioTrack.label || undefined };
      }
      chunksRef.current = [];
      const mimeType = pickMimeType();
      const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) chunksRef.current.push(e.data);
      };
      recorder.onstop = () => {
        void uploadSample(new Blob(chunksRef.current, { type: recorder.mimeType || "audio/webm" }));
      };
      recorderRef.current = recorder;
      recorder.start();
      setRecording(true);
      setFeedback("");
      setNextEnabled(false);
      deadlineRef.current = Date.now() + ROLLCALL_STEP_SECONDS * 1000;
      timerRef.current = setInterval(() => {
        const left = Math.max(0, Math.ceil((deadlineRef.current - Date.now()) / 1000));
        setRemaining(left);
        if (left <= 0) stopRecording(true);
      }, 250);
    } catch (err) {
      setFeedback("Could not access the microphone: " + (err as Error).message);
    }
  }


  function advanceOrFinish() {
    if (redoOneRef.current !== null) {
      redoOneRef.current = null;
      setPhase("summary");
      return;
    }
    const next = stepIndex + 1;
    if (next >= characters.length) setPhase("summary");
    else setStepIndex(next);
  }

  function redoOne(characterId: string) {
    redoOneRef.current = characterId;
    setVerificationResult(null);
    setStepIndex(characters.findIndex((c) => c.id === characterId));
    setPhase("steps");
  }

  function redoAll() {
    redoOneRef.current = null;
    setVerificationResult(null);
    setStepIndex(0);
    setResults(new Map());
    setPhase("steps");
  }

  function handleClose() {
    stopRecording(false);
    onClose();
  }

  async function handleDone() {
    // If already verified ok/partial or user clicks final button, finish
    if (verificationResult !== null && verificationResult.verified !== "failed") {
      onDone();
      onClose();
      return;
    }
    setVerifying(true);
    setFeedback("Verifying voice check-in…");
    try {
      const res = await fetch(`/api/campaigns/${campaignId}/sessions/${sessionId}/rollcall/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok) {
        setVerificationResult({
          verified: data.verified,
          summary: data.summary,
          problems: data.problems,
          message: data.message,
        });
        if (data.verified === "ok") {
          onDone();
          onClose();
          return;
        }
      } else {
        onDone();
        onClose();
      }
    } catch {
      onDone();
      onClose();
    } finally {
      setVerifying(false);
    }
  }

  async function handleAcceptPartial() {
    try {
      await fetch(`/api/campaigns/${campaignId}/sessions/${sessionId}/rollcall/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "accept_partial" }),
      });
    } catch {
      // ignore
    }
    onDone();
    onClose();
  }

  const current = characters[stepIndex];

  return (
    <Modal open={open} onClose={handleClose} title="Voice check-in">
      {phase === "steps" && current && (
        <div className="space-y-2">
          <p className="text-sm text-text-muted">
            Now speaking for: <strong className="text-text-primary">{current.name}</strong>
          </p>
          <p className="text-base text-text-primary">"{current.phrase}"</p>
          <p className="text-sm text-text-muted">One phrase is enough — no need to tell a story.</p>
          <p className="font-mono text-lg text-text-primary">{fmt(remaining)}</p>
          <div className="flex gap-2">
            <Button variant="primary" onClick={() => (recording ? stopRecording(true) : void startRecording())}>
              {recording ? "Stop" : nextEnabled ? "Re-record" : "● Record"}
            </Button>
            <Button variant="secondary" onClick={advanceOrFinish} disabled={!nextEnabled}>
              Next
            </Button>
            <Button variant="ghost" onClick={handleClose}>
              Cancel
            </Button>
          </div>
          {feedback && (
            <p role="status" className="text-sm text-text-muted">
              {feedback}
            </p>
          )}
        </div>
      )}

      {phase === "summary" && (
        <div className="space-y-3">
          <h4 className="text-sm font-semibold text-text-primary">Voice check-in results</h4>
          <div className="space-y-1">
            {characters.map((c) => {
              const result = results.get(c.id) ?? "skipped";
              return (
                <div key={c.id} className="flex items-center justify-between gap-2 text-sm">
                  <span className="text-text-primary">{c.name}</span>
                  <div className="flex items-center gap-2">
                    <Badge tone={result === "recorded" ? "success" : "error"}>{result}</Badge>
                    <Button variant="ghost" onClick={() => redoOne(c.id)}>
                      Redo
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Verification feedback (§5a) */}
          {verificationResult?.verified === "ok" && (
            <div className="rounded p-2 text-xs bg-green-500/10 text-state-active font-medium">
              ✓ {verificationResult.summary || "Recognized — all good"}
            </div>
          )}
          {verificationResult?.verified === "unverified" && (
            <div className="rounded p-2 text-xs text-text-muted bg-panel/50">
              {verificationResult.message || "Voice check-in verification unavailable"}
            </div>
          )}
          {verificationResult?.verified === "failed" && (
            <div className="space-y-2 rounded border border-state-error/30 p-2.5">
              <div className="text-xs font-semibold text-state-error">
                {verificationResult.summary || "Problems found during voice check-in verification:"}
              </div>
              <ul className="text-xs space-y-1">
                {verificationResult.problems?.map((p, i) => (
                  <li key={i} className="flex items-center justify-between gap-2 p-1 rounded bg-panel/40">
                    <span className={p.isHint ? "text-text-muted" : "text-state-error"}>{p.message}</span>
                    {p.slotId && (
                      <Button variant="ghost" onClick={() => redoOne(p.slotId!)}>
                        Re-record
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
              <div className="flex justify-end pt-1">
                <Button variant="secondary" onClick={handleAcceptPartial}>
                  Continue anyway
                </Button>
              </div>
            </div>
          )}

          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={redoAll} disabled={verifying}>
              Redo all
            </Button>
            <Button
              variant="primary"
              disabled={verifying}
              onClick={handleDone}
            >
              {verifying ? "Verifying…" : verificationResult?.verified === "ok" ? "Finish" : "Done"}
            </Button>
          </div>
        </div>
      )}

      {phase === "steps" && !current && <p className="text-sm text-text-muted">No one to check in yet — add people first.</p>}
    </Modal>
  );
}
