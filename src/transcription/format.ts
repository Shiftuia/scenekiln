import type { TranscriptSegment } from "./provider.js";

export function formatTimestamp(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const mm = Math.floor(total / 60)
    .toString()
    .padStart(2, "0");
  const ss = (total % 60).toString().padStart(2, "0");
  return `${mm}:${ss}`;
}

/**
 * Merges consecutive same-speaker segments into turns and renders them one
 * per line as `[mm:ss] Speaker N: text`. Speaker indices are whatever the
 * ASR model assigned for THIS request (they restart at 0 on every call —
 * see docs/stt-diarization.md), so the labels are deliberately generic:
 * mapping "Speaker 1" to a party member / the GM is the analyst LLM's job,
 * from what is said, and real player names must never enter here.
 *
 * Returns undefined when no segment carries a speaker index so callers can
 * fall back to the provider's plain text.
 */
export function formatDiarizedTranscript(segments: TranscriptSegment[] | undefined): string | undefined {
  if (!segments?.length || !segments.some((s) => s.speaker !== undefined)) return undefined;

  type Turn = { speaker: number; start: number; text: string };
  const turns: Turn[] = [];
  for (const s of segments) {
    const text = s.text.trim();
    if (!text) continue;
    const speaker = s.speaker ?? 0;
    const last = turns[turns.length - 1];
    if (last && last.speaker === speaker) {
      last.text += ` ${text}`;
    } else {
      turns.push({ speaker, start: s.start, text });
    }
  }
  if (turns.length === 0) return undefined;
  return turns.map((t) => `[${formatTimestamp(t.start)}] Speaker ${t.speaker}: ${t.text}`).join("\n");
}

/** Distinct speaker indices present in a diarized result, in first-appearance order. */
export function distinctSpeakers(segments: TranscriptSegment[] | undefined): number[] {
  const seen: number[] = [];
  for (const s of segments ?? []) {
    if (s.speaker !== undefined && !seen.includes(s.speaker)) seen.push(s.speaker);
  }
  return seen;
}
