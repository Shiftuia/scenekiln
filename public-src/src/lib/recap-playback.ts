export interface RecapSlide {
  imageUrl: string;
  caption: string;
  startMs: number;
  durationMs: number;
  audioUrl?: string;
}

export function activeSlideIndex(slides: readonly RecapSlide[], playbackMs: number): number {
  if (slides.length === 0) return -1;
  const index = slides.findIndex((slide) => playbackMs >= slide.startMs && playbackMs < slide.startMs + slide.durationMs);
  if (index >= 0) return index;
  return playbackMs < slides[0].startMs ? 0 : slides.length - 1;
}

export function slideSeekMs(slides: readonly RecapSlide[], index: number, direction: -1 | 1): number {
  if (slides.length === 0) return 0;
  const targetIndex = Math.max(0, Math.min(slides.length - 1, index + direction));
  return slides[targetIndex].startMs;
}

/** Card 2: pause between slides while their own audio clips are swapped (~400ms, per the decision doc). */
export const SLIDE_TRANSITION_MS = 400;

/** Top banner copy from App.tsx — reused verbatim per UX review M4 requirement 2. */
export const PAID_CALLS_DISABLED_MESSAGE = "Recording and images are switched off on this server. Ask whoever runs it to enable paid calls.";
export const RECAP_GENERIC_ERROR_MESSAGE = "Couldn't generate the recap, try again later";
export const PAID_CALLS_DISABLED_BUTTON_TITLE = "Generation is disabled: paid provider calls are turned off on this server (PAID_CALLS_ENABLED).";
export const PAID_CALLS_DISABLED_RETRY_TITLE = "Retry is disabled: paid provider calls are turned off on this server (PAID_CALLS_ENABLED).";

export function isPaidCallsDisabledError(error: unknown): boolean {
  if (!error) return false;
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes("PaidCallsDisabled") ||
    message.includes("PAID_CALLS_ENABLED") ||
    message.includes("paid calls are disabled") ||
    message.includes("Paid provider call blocked")
  );
}

export interface RecapErrorInfo {
  displayMessage: string;
  rawError: string;
  isPaidCallsDisabled: boolean;
}

export function mapRecapErrorMessage(error: unknown): RecapErrorInfo {
  const raw = error instanceof Error ? error.message : String(error);
  const disabled = isPaidCallsDisabledError(raw);
  return {
    displayMessage: disabled ? PAID_CALLS_DISABLED_MESSAGE : RECAP_GENERIC_ERROR_MESSAGE,
    rawError: raw,
    isPaidCallsDisabled: disabled,
  };
}

export function formatRecapEstimate(imageCount?: number, estimatedCostUsd?: number): string {
  const count = imageCount ?? 0;
  if (estimatedCostUsd !== undefined && estimatedCostUsd > 0) {
    return `Generate recap: ~${count} images, ~$${estimatedCostUsd.toFixed(2)}?`;
  }
  return `Generate recap: ~${count} images?`;
}

