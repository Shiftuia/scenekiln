import type { TranscriptSegment } from "../transcription/provider.js";

/** One rollcall self-introduction, in the order it was recorded ahead of a chunk's real audio (rollcall-prefix strategy). */
export interface RollcallIntro {
  /** Roster character id this sample was recorded for. */
  characterId: string;
  characterName: string;
  /** Alternate name(s) that count as a match in the self-intro text (today: the character's playerName, when set) — a self-intro says "я играю за <Борина>" or similar, naming the CHARACTER, but a diarized segment can also carry the speaking player's own name; matching either is deliberately permissive since a false negative (falls back to null) costs nothing but a missed match costs a mislabeled speaker for the whole chunk. */
  aliases?: string[];
  /** Whether this intro represents the game master / host slot (§3). */
  isHost?: boolean;
}

export interface SpeakerAttributionEntry {
  /** "Speaker N" as the diarized transcript renders it (see format.ts). */
  label: string;
  /** Roster character name, or null when unresolved. */
  character: string | null;
  confidence: "high" | "medium" | "low";
}

export interface TrimPrefixResult {
  /** Same shape as the provider's segments, minus every segment that started before prefixDurationSeconds, with start/end shifted back by that many seconds so downstream timecodes read as if the prefix never happened. */
  segments: TranscriptSegment[];
  /** One entry per distinct speaker index seen in the PREFIX portion whose self-intro text could be matched to a roster member — the rollcall-prefix strategy's speaker map, ready to feed straight into the speaker-attribution stage. */
  speakerMap: SpeakerAttributionEntry[];
}

/**
 * Post-transcription trim for the rollcall-prefix strategy (ADR 0002 §4):
 * the rollcall's own voice samples were concatenated
 * onto the front of the chunk's audio before transcription (see
 * audio-mix.ts) purely so the ASR model hears each self-intro and assigns
 * it a "Speaker N" index; this function throws that prefix audio's own
 * segments away and shifts every remaining segment's timecodes back by
 * `prefixDurationSeconds` so the persisted transcript reads exactly as if
 * the rollcall never happened. Nothing from the REAL chunk is ever dropped:
 * a segment straddling the boundary (start < prefixDurationSeconds <= end)
 * is kept, clamped to start at 0 — the alternative (dropping it outright)
 * would lose real spoken words at exactly the moment the rollcall handed
 * off to the game.
 */
export function trimPrefixSegments(
  segments: TranscriptSegment[],
  prefixDurationSeconds: number,
  intros: RollcallIntro[],
): TrimPrefixResult {
  const prefixSegments = segments.filter((s) => s.start < prefixDurationSeconds);
  const realSegments = segments
    .filter((s) => s.end > prefixDurationSeconds)
    .map((s) => ({
      ...s,
      start: Math.max(0, s.start - prefixDurationSeconds),
      end: Math.max(0, s.end - prefixDurationSeconds),
    }));

  const speakerMap = buildSpeakerMap(prefixSegments, intros);
  return { segments: realSegments, speakerMap };
}

/** Matches each distinct speaker index in the prefix to a roster member by scanning its self-intro text for the character's name (or an alias) — a direct string match, not an LLM call: the rollcall-prefix strategy's whole point is that the speaker already said who they are, in view of the transcript, so a plain substring match is both cheaper and more auditable than asking a model to re-derive it. */
function buildSpeakerMap(prefixSegments: TranscriptSegment[], intros: RollcallIntro[]): SpeakerAttributionEntry[] {
  const bySpeaker = new Map<number, string>();
  for (const seg of prefixSegments) {
    if (seg.speaker === undefined) continue;
    const existing = bySpeaker.get(seg.speaker) ?? "";
    bySpeaker.set(seg.speaker, `${existing} ${seg.text}`.trim());
  }

  const entries: SpeakerAttributionEntry[] = [];
  for (const [speaker, text] of bySpeaker) {
    const match = intros.find((intro) =>
      containsName(text, intro.characterName) || (intro.aliases ?? []).some((alias) => containsName(text, alias)),
    );
    entries.push({
      label: `Speaker ${speaker}`,
      character: match ? match.characterName : null,
      confidence: match ? "high" : "low",
    });
  }
  return entries.sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
}

function containsName(haystack: string, name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return false;
  return haystack.toLowerCase().includes(trimmed.toLowerCase());
}
