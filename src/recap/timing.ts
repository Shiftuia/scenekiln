/** Measured chars/second for narration speech-rate budgeting (decision doc §0: 14.9 for Russian). Add other languages here as they're measured; unmeasured languages fall back to DEFAULT_CHARS_PER_SECOND. */
export const CHARS_PER_SECOND_BY_LANGUAGE: Record<string, number> = { ru: 14.9 };
export const DEFAULT_CHARS_PER_SECOND = 15;

export function charsPerSecond(language: string): number {
  return CHARS_PER_SECOND_BY_LANGUAGE[language] ?? DEFAULT_CHARS_PER_SECOND;
}

/** Text budget for one narration segment so its synthesized audio runs ~secondsPerImage long (card 1: "budget = seconds × measured speech rate"). */
export function segmentCharBudget(secondsPerImage: number, language: string): number {
  return Math.max(1, Math.round(secondsPerImage * charsPerSecond(language)));
}

/** Fallback duration estimate for a piece of text when ffprobe can't measure its actual synthesized clip (missing ffprobe, or a silent fallback frame) — the same measured chars/second rate used to size the decision doc's cost estimates. */
export function estimateDurationMsFromChars(text: string, language: string): number {
  return Math.round((text.length / charsPerSecond(language)) * 1000);
}
