import type { TranscriptSegment } from "../transcription/provider.js";
import type { SpeakerAttributionEntry } from "./trim-segments.js";

export interface ChunkQualityInput {
  /** Roster character ids used in the rollcall prefix (maps to speaker labels). */
  rollcallCharacterIds: string[];
  /** The speaker map produced from the rollcall prefix. */
  rollcallSpeakerMap: SpeakerAttributionEntry[];
  /** The raw segments of the REAL chunk body (prefix already trimmed out). */
  bodySegments: TranscriptSegment[];
  /** Whether the "host" slot was included in the rollcall (host is never counted as "extra"). */
  hasHostSlot?: boolean;
  /** Coverage threshold (default 0.50). */
  minCoverage?: number;
  /** Max extra speakers in chunk body beyond rollcall labels (default 1 = host/guest). */
  maxExtraSpeakers?: number;
}

export type ChunkQuality = "ok" | "degraded" | "failed";

export interface ChunkQualityResult {
  quality: ChunkQuality;
  reasons: string[];
  /** The subset of rollcallSpeakerMap entries that passed their self-intro check. */
  verifiedEntries: SpeakerAttributionEntry[];
}

const DEFAULT_MIN_COVERAGE = 0.50;
const DEFAULT_MAX_EXTRA_SPEAKERS = 1;

/**
 * Code-only (no LLM) quality checks on a chunk's rollcall-prefix result.
 * Returns a quality verdict and list of issues — no model call, runs
 * synchronously, never throws.
 *
 * Checks (from the task spec §1):
 * 1. Distinctness: all N rollcall samples got distinct speaker labels.
 * 2. Self-introduction by text: already validated by trimPrefixSegments/buildSpeakerMap
 *    (entries with character===null failed text match — treat as suspect).
 * 3. Coverage: fraction of chunk body speech assigned to rollcall speaker labels.
 * 4. Extra speakers: chunk body contains more speaker labels than expected.
 */
export function checkChunkRollcallQuality(input: ChunkQualityInput): ChunkQualityResult {
  const reasons: string[] = [];

  // ── 1. Distinctness: check for two different rollcall slots mapped to same speaker label ──
  const labelToCharacter = new Map<string, string>();
  let distinctnessFailed = false;
  for (const entry of input.rollcallSpeakerMap) {
    if (entry.character === null) continue;
    const existing = labelToCharacter.get(entry.label);
    if (existing && existing !== entry.character) {
      distinctnessFailed = true;
      reasons.push(`voices merged: "${existing}" and "${entry.character}" share speaker label ${entry.label} — diarization cannot distinguish them`);
    } else {
      labelToCharacter.set(entry.label, entry.character);
    }
  }

  // Check: multiple characters sharing the same label (different chars, same label)
  const characterToLabels = new Map<string, Set<string>>();
  for (const entry of input.rollcallSpeakerMap) {
    if (entry.character === null) continue;
    if (!characterToLabels.has(entry.character)) characterToLabels.set(entry.character, new Set());
    characterToLabels.get(entry.character)!.add(entry.label);
  }
  // Two rollcall chars with the same label
  const labelsUsed = new Map<string, string>();
  for (const entry of input.rollcallSpeakerMap) {
    if (entry.character === null) continue;
    const existingChar = labelsUsed.get(entry.label);
    if (existingChar !== undefined && existingChar !== entry.character) {
      distinctnessFailed = true;
      if (!reasons.some((r) => r.includes(entry.label))) {
        reasons.push(`voices merged: "${existingChar}" and "${entry.character}" share speaker label ${entry.label} — diarization cannot distinguish them`);
      }
    } else {
      labelsUsed.set(entry.label, entry.character);
    }
  }

  // ── 2. Self-intro by text: entries with character===null failed the text match ──
  const unresolved = input.rollcallSpeakerMap.filter((e) => e.character === null);
  const verifiedEntries = input.rollcallSpeakerMap.filter((e) => e.character !== null);
  if (unresolved.length > 0) {
    reasons.push(`${unresolved.length} rollcall slot(s) had no recognizable self-introduction (${unresolved.map((e) => e.label).join(", ")})`);
  }

  // ── 3. Coverage: what fraction of body speech is assigned to rollcall labels ──
  if (input.bodySegments.length > 0) {
    const rollcallLabels = new Set(input.rollcallSpeakerMap.map((e) => e.label));
    let totalBodySeconds = 0;
    let coveredSeconds = 0;
    for (const seg of input.bodySegments) {
      const dur = Math.max(0, seg.end - seg.start);
      totalBodySeconds += dur;
      const segLabel = seg.speaker !== undefined ? `Speaker ${seg.speaker}` : undefined;
      if (segLabel && rollcallLabels.has(segLabel)) {
        coveredSeconds += dur;
      }
    }
    if (totalBodySeconds > 0) {
      const coverage = coveredSeconds / totalBodySeconds;
      const threshold = input.minCoverage ?? DEFAULT_MIN_COVERAGE;
      if (coverage < threshold) {
        reasons.push(`Rollcall speaker coverage in chunk body is ${(coverage * 100).toFixed(0)}% (threshold: ${(threshold * 100).toFixed(0)}%) — many segments assigned to unknown speakers`);
      }
    }

    // ── 4. Extra speakers: labels in body not in rollcall ──
    const bodySpeakers = new Set<string>();
    for (const seg of input.bodySegments) {
      if (seg.speaker !== undefined) bodySpeakers.add(`Speaker ${seg.speaker}`);
    }
    const extraLabels = Array.from(bodySpeakers).filter((label) => !rollcallLabels.has(label));
    const maxExtra = input.maxExtraSpeakers ?? DEFAULT_MAX_EXTRA_SPEAKERS;
    if (extraLabels.length > maxExtra) {
      reasons.push(`${extraLabels.length} extra speaker label(s) in chunk body not in rollcall (${extraLabels.join(", ")}), expected ≤${maxExtra}`);
    }
  }

  // ── Determine overall quality ──
  let quality: ChunkQuality;
  if (distinctnessFailed || (unresolved.length > 0 && unresolved.length === input.rollcallSpeakerMap.length)) {
    // All slots failed, or speakers merged = fully failed
    quality = "failed";
  } else if (reasons.length > 0) {
    quality = "degraded";
  } else {
    quality = "ok";
  }

  return { quality, reasons, verifiedEntries };
}
