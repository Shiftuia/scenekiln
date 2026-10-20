import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { ChevronLeft, ChevronRight, Clapperboard, Pause, Play, RotateCcw, X } from "lucide-react";
import { IconButton, KenBurnsImage, Toggle } from "../ui/index.js";
import type { KenBurnsHandle } from "../../hooks/useKenBurns.js";
import { getJson, methodJson } from "../../lib/api.js";
import {
  activeSlideIndex,
  formatRecapEstimate,
  mapRecapErrorMessage,
  PAID_CALLS_DISABLED_BUTTON_TITLE,
  PAID_CALLS_DISABLED_RETRY_TITLE,
  slideSeekMs,
  SLIDE_TRANSITION_MS,
  type RecapErrorInfo,
} from "../../lib/recap-playback.js";
import type { RecapManifest } from "../../lib/types.js";

const POLL_MS = 1_500;

function recapPath(campaignId: string, sessionId: string, suffix = ""): string {
  return `/api/campaigns/${encodeURIComponent(campaignId)}/sessions/${encodeURIComponent(sessionId)}/recap${suffix}`;
}

function formatTime(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export interface RecapPlayerProps {
  campaignId: string;
  sessionId: string;
  sessionLabel: string;
  onClose: () => void;
  paidCallsEnabled?: boolean;
}

export function RecapPlayer({ campaignId, sessionId, sessionLabel, onClose, paidCallsEnabled: propPaidCallsEnabled }: RecapPlayerProps) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const previouslyFocused = useRef<HTMLElement | null>(null);
  const motionHandle = useRef<KenBurnsHandle | null>(null);
  const silentTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const transitionTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [manifest, setManifest] = useState<RecapManifest | null>(null);
  const [requested, setRequested] = useState(false);
  const [message, setMessage] = useState("Preparing recap…");
  const [errorInfo, setErrorInfo] = useState<RecapErrorInfo | null>(null);
  // Legacy (shared-audio) recaps derive activeIndex from playbackMs against
  // the whole file; per-segment recaps drive activeIndex directly (each
  // slide has its own clip/timer with no shared timeline to read from —
  // see card 2 / lib/recap-playback.ts).
  const [activeIndex, setActiveIndex] = useState(0);
  const [slideLocalMs, setSlideLocalMs] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [showCaptions, setShowCaptions] = useState(true);

  const effectivePaidCallsEnabled = propPaidCallsEnabled ?? manifest?.paidCallsEnabled ?? true;

  const estimatePrompt = useMemo(() => {
    return formatRecapEstimate(manifest?.imageCount, manifest?.estimatedCostUsd);
  }, [manifest?.estimatedCostUsd, manifest?.imageCount]);

  const loadManifest = useCallback(async () => {
    try {
      const next = await getJson<RecapManifest>(recapPath(campaignId, sessionId));
      setManifest(next);
      if (next.status === "FAILED") {
        const mapped = mapRecapErrorMessage(next.error || "Recap generation failed.");
        setErrorInfo(mapped);
        console.error("Recap manifest reports FAILED:", mapped.rawError);
        return next;
      }
      if (next.status === "READY" && next.slides?.length) {
        setErrorInfo(null);
        setMessage("Press play to start the recap.");
      } else if (next.status === "GENERATING_SCRIPT") {
        setErrorInfo(null);
        setMessage("Writing the storyteller narration…");
      } else if (next.status === "GENERATING_AUDIO") {
        setErrorInfo(null);
        setMessage("Producing narration audio…");
      } else {
        setErrorInfo(null);
      }
      return next;
    } catch (reason: unknown) {
      const mapped = mapRecapErrorMessage(reason instanceof Error ? reason.message : "Could not load recap status.");
      setErrorInfo(mapped);
      console.error("Failed to load recap manifest:", mapped.rawError);
      return null;
    }
  }, [campaignId, sessionId]);

  const trigger = useCallback(async () => {
    setErrorInfo(null);
    setActiveIndex(0);
    setSlideLocalMs(0);
    setMessage("Preparing recap…");
    try {
      await methodJson("POST", recapPath(campaignId, sessionId));
      setRequested(true);
      await loadManifest();
    } catch (reason: unknown) {
      const mapped = mapRecapErrorMessage(reason instanceof Error ? reason.message : "Could not start recap generation.");
      setErrorInfo(mapped);
      console.error("Failed to trigger recap generation:", mapped.rawError);
    }
  }, [campaignId, loadManifest, sessionId]);

  const handleGenerate = async () => {
    if (!effectivePaidCallsEnabled) return;
    if (!window.confirm(estimatePrompt)) return;
    await trigger();
  };

  const handleRetry = async () => {
    if (!effectivePaidCallsEnabled) return;
    await trigger();
  };

  useEffect(() => {
    void loadManifest();
  }, [loadManifest]);

  useEffect(() => {
    if (manifest?.status === "READY" || (manifest?.status === "PENDING" && !requested) || errorInfo) return;
    const timer = window.setInterval(() => {
      void loadManifest().catch((reason: unknown) => {
        const mapped = mapRecapErrorMessage(reason instanceof Error ? reason.message : "Could not load recap status.");
        setErrorInfo(mapped);
        console.error("Recap poll error:", mapped.rawError);
      });
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [errorInfo, loadManifest, manifest?.status, requested]);

  useEffect(() => {
    previouslyFocused.current = document.activeElement as HTMLElement | null;
    panelRef.current?.focus();
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = previousOverflow;
      previouslyFocused.current?.focus?.();
      if (silentTimer.current) clearInterval(silentTimer.current);
      if (transitionTimer.current) clearTimeout(transitionTimer.current);
    };
  }, [onClose]);

  const slides = manifest?.slides || [];
  const legacySharedAudio = Boolean(manifest?.audioUrl);
  const durationMs = manifest?.durationMs || 0;
  const progressMax = Math.max(durationMs, 1);
  const activeSlide = activeIndex >= 0 && activeIndex < slides.length ? slides[activeIndex] : undefined;
  // Cumulative playback position across every slide, for the progress bar —
  // legacy recaps read this straight off the shared file's currentTime.
  const playbackMs = legacySharedAudio ? slideLocalMs : (activeSlide ? activeSlide.startMs + slideLocalMs : 0);

  useEffect(() => {
    if (playing) motionHandle.current?.play();
    else motionHandle.current?.pause();
  }, [playing, activeIndex]);

  // --- Legacy path: one shared <audio> element, activeIndex derived from its currentTime. ---
  const syncLegacyPlayback = useCallback(() => {
    const audio = audioRef.current;
    if (audio) setSlideLocalMs(audio.currentTime * 1000);
  }, []);
  useEffect(() => {
    if (!legacySharedAudio) return;
    setActiveIndex(activeSlideIndex(slides, slideLocalMs));
  }, [legacySharedAudio, slideLocalMs, slides]);

  // --- Per-segment path: advance to the next slide when the current one's own clip/timer ends. ---
  const advanceSlide = useCallback(() => {
    setActiveIndex((i) => {
      if (i + 1 >= slides.length) {
        setPlaying(false);
        return i;
      }
      return i + 1;
    });
    setSlideLocalMs(0);
  }, [slides.length]);

  const onSegmentSlideEnded = useCallback(() => {
    if (transitionTimer.current) clearTimeout(transitionTimer.current);
    transitionTimer.current = setTimeout(advanceSlide, SLIDE_TRANSITION_MS);
  }, [advanceSlide]);

  // Silent slides (segment synthesis permanently failed, or the text was
  // empty) have no <audio> element to drive timing off — a plain interval
  // stands in so the image still stays up for its own durationMs.
  useEffect(() => {
    if (legacySharedAudio || !activeSlide || activeSlide.audioUrl || !playing) return;
    const start = Date.now();
    silentTimer.current = setInterval(() => {
      const elapsed = Date.now() - start;
      if (elapsed >= activeSlide.durationMs) {
        if (silentTimer.current) clearInterval(silentTimer.current);
        onSegmentSlideEnded();
      } else {
        setSlideLocalMs(elapsed);
      }
    }, 100);
    return () => { if (silentTimer.current) clearInterval(silentTimer.current); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [legacySharedAudio, activeIndex, playing]);

  const syncSegmentPlayback = useCallback(() => {
    const audio = audioRef.current;
    if (audio) setSlideLocalMs(audio.currentTime * 1000);
  }, []);

  async function togglePlayback() {
    if (legacySharedAudio) {
      const audio = audioRef.current;
      if (!audio) return;
      if (audio.paused) {
        try { await audio.play(); setPlaying(true); } catch { setErrorInfo(mapRecapErrorMessage("Playback was blocked. Press Play again to allow audio.")); }
      } else {
        audio.pause();
        setPlaying(false);
      }
      return;
    }
    if (!playing) {
      const audio = audioRef.current;
      try {
        if (audio && activeSlide?.audioUrl) await audio.play();
        setPlaying(true);
      } catch {
        setErrorInfo(mapRecapErrorMessage("Playback was blocked. Press Play again to allow audio."));
      }
    } else {
      audioRef.current?.pause();
      if (transitionTimer.current) clearTimeout(transitionTimer.current);
      setPlaying(false);
    }
  }

  function seek(milliseconds: number) {
    if (legacySharedAudio) {
      const audio = audioRef.current;
      if (!audio) return;
      audio.currentTime = Math.max(0, Math.min(durationMs, milliseconds)) / 1000;
      syncLegacyPlayback();
      return;
    }
    const targetIndex = activeSlideIndex(slides, Math.max(0, Math.min(durationMs, milliseconds)));
    setActiveIndex(targetIndex);
    setSlideLocalMs(0);
  }

  function seekSlide(direction: -1 | 1) {
    if (legacySharedAudio) { seek(slideSeekMs(slides, activeIndex, direction)); return; }
    if (transitionTimer.current) clearTimeout(transitionTimer.current);
    const targetIndex = Math.max(0, Math.min(slides.length - 1, activeIndex + direction));
    setActiveIndex(targetIndex);
    setSlideLocalMs(0);
  }

  const sceneLabel = useMemo(() => {
    if (activeSlide) return `Slide ${activeIndex + 1} of ${slides.length}`;
    if (manifest?.status === "PENDING" && !requested && !errorInfo) return "Generate recap";
    return "Recap loading";
  }, [activeIndex, activeSlide, errorInfo, manifest?.status, requested, slides.length]);

  const hasPlayableAudio = legacySharedAudio ? Boolean(manifest?.audioUrl) : slides.length > 0;

  return (
    <div ref={panelRef} tabIndex={-1} className="fixed inset-0 z-50 bg-ink-950 text-text-primary" role="dialog" aria-modal="true" aria-label={`Recap: ${sessionLabel}`}>
      {legacySharedAudio && manifest?.audioUrl && (
        <audio ref={audioRef} src={manifest.audioUrl} onTimeUpdate={syncLegacyPlayback} onSeeked={syncLegacyPlayback} onEnded={() => setPlaying(false)} />
      )}
      {!legacySharedAudio && activeSlide?.audioUrl && (
        <audio key={activeSlide.audioUrl} ref={audioRef} src={activeSlide.audioUrl} autoPlay={playing} onTimeUpdate={syncSegmentPlayback} onEnded={onSegmentSlideEnded} />
      )}
      <div className="absolute inset-0 overflow-hidden bg-surface-1">
        <AnimatePresence initial={false}>
          {activeSlide && (
            <motion.div key={activeSlide.imageUrl} className="absolute inset-0" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.7 }}>
              <KenBurnsImage src={`${activeSlide.imageUrl}#recap-${activeIndex}`} alt={activeSlide.caption || sceneLabel} durationMs={activeSlide.durationMs} zoomRange={[1, 1.14]} panRangePct={4} onHandle={(handle) => { motionHandle.current = handle; }} className="h-full w-full" imgClassName="h-full w-full" />
            </motion.div>
          )}
        </AnimatePresence>
        {!activeSlide && (
          <div className="flex h-full flex-col items-center justify-center gap-4 text-center px-4">
            {manifest?.status === "PENDING" && !requested && !errorInfo ? (
              <div className="flex flex-col items-center gap-3">
                <p className="max-w-md font-display text-xl text-text-primary">
                  {estimatePrompt}
                </p>
                <button
                  type="button"
                  disabled={!effectivePaidCallsEnabled}
                  title={!effectivePaidCallsEnabled ? PAID_CALLS_DISABLED_BUTTON_TITLE : undefined}
                  onClick={() => void handleGenerate()}
                  className="inline-flex h-12 items-center justify-center gap-2 rounded-full bg-accent px-6 font-semibold text-ink-950 transition hover:bg-accent-strong disabled:cursor-not-allowed disabled:bg-surface-4 disabled:text-text-faint"
                >
                  <Clapperboard className="h-5 w-5" />Generate recap
                </button>
              </div>
            ) : !errorInfo ? (
              <div className="text-text-muted">{message}</div>
            ) : null}
          </div>
        )}
        <div className="absolute inset-x-0 top-0 h-32 bg-gradient-to-b from-ink-950/80 to-transparent" />
        <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-ink-950 via-ink-950/65 to-transparent px-4 pb-5 pt-24 sm:px-8 sm:pb-8">
          {showCaptions && activeSlide?.caption && <p className="mx-auto mb-5 max-w-3xl text-center font-display text-xl leading-snug text-text-primary drop-shadow-md sm:text-2xl">{activeSlide.caption}</p>}
          <div className="mx-auto max-w-4xl">
            <input aria-label="Recap playback position" className="w-full accent-accent" type="range" min="0" max={progressMax} value={Math.min(playbackMs, progressMax)} onChange={(event) => seek(Number(event.target.value))} disabled={!hasPlayableAudio} />
            <div className="mt-2 flex items-center justify-between text-xs text-text-muted"><span>{formatTime(playbackMs)}</span><span>{formatTime(durationMs)}</span></div>
            <div className="mt-3 flex flex-wrap items-center justify-center gap-2 sm:gap-3">
              <IconButton icon={<ChevronLeft className="h-5 w-5" />} label="Previous slide" onClick={() => seekSlide(-1)} disabled={!activeSlide || activeIndex === 0} />
              <button type="button" onClick={() => void togglePlayback()} disabled={!hasPlayableAudio} className="inline-flex h-12 min-w-28 items-center justify-center gap-2 rounded-full bg-accent px-5 font-semibold text-ink-950 transition hover:bg-accent-strong disabled:cursor-not-allowed disabled:bg-surface-4 disabled:text-text-faint">
                {playing ? <Pause className="h-5 w-5" /> : <Play className="h-5 w-5" />}{playing ? "Pause" : "Play"}
              </button>
              <IconButton icon={<ChevronRight className="h-5 w-5" />} label="Next slide" onClick={() => seekSlide(1)} disabled={!activeSlide || activeIndex === slides.length - 1} />
              <Toggle id={`recap-captions-${sessionId}`} checked={showCaptions} onChange={(event) => setShowCaptions(event.target.checked)} label="Captions" />
            </div>
            {errorInfo && (
              <div className="mt-4 flex flex-col items-center justify-center gap-2 text-center text-sm">
                <div className="flex flex-wrap items-center justify-center gap-3 text-state-error">
                  <span>{errorInfo.displayMessage}</span>
                  {!errorInfo.isPaidCallsDisabled && (
                    <button
                      type="button"
                      disabled={!effectivePaidCallsEnabled}
                      title={!effectivePaidCallsEnabled ? PAID_CALLS_DISABLED_RETRY_TITLE : undefined}
                      onClick={() => void handleRetry()}
                      className="inline-flex items-center gap-1 rounded-md border border-state-error/60 px-3 py-1.5 text-text-primary hover:bg-state-error/15 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <RotateCcw className="h-4 w-4" />Retry
                    </button>
                  )}
                </div>
                {!errorInfo.isPaidCallsDisabled && errorInfo.rawError && (
                  <details className="text-xs text-text-faint">
                    <summary className="cursor-pointer hover:underline">Details</summary>
                    <pre className="mt-1 max-w-xl whitespace-pre-wrap text-left font-mono text-[10px] text-text-muted">{errorInfo.rawError}</pre>
                  </details>
                )}
              </div>
            )}
            {!errorInfo && !hasPlayableAudio && manifest?.status !== "PENDING" && <p className="mt-4 text-center text-sm text-text-muted">{message}</p>}
          </div>
        </div>
      </div>
      <div className="absolute left-4 top-4 z-10 flex items-center gap-3 sm:left-8 sm:top-6"><span className="rounded-full bg-ink-950/60 px-3 py-1 text-sm backdrop-blur">{sceneLabel}</span></div>
      <IconButton icon={<X className="h-5 w-5" />} label="Close recap" onClick={onClose} className="absolute right-4 top-4 z-10 bg-ink-950/60 backdrop-blur hover:bg-ink-950/85 sm:right-8 sm:top-6" />
    </div>
  );
}
