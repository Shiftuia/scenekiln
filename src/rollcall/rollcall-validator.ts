export interface RollcallSlot {
  characterId: string;
  characterName: string;
  playerName?: string;
  isHost?: boolean;
  startTime: number;
  endTime: number;
  durationSeconds: number;
}

export interface RollcallSegment {
  text: string;
  start: number;
  end: number;
  speaker?: number;
}

export interface RollcallValidationProblem {
  kind: "unrecognized" | "extra_voice" | "voices_merged" | "wrong_name" | "unknown_name";
  slotId?: string;
  slotIds?: string[];
  slotName?: string;
  message: string;
  isHint?: boolean;
}

export interface RollcallValidationResult {
  verified: "ok" | "failed";
  summary: string;
  recognizedCount: number;
  totalCount: number;
  problems: RollcallValidationProblem[];
}

function normalize(s: string): string {
  return s.toLowerCase().trim();
}

function containsWord(haystack: string, needle: string): boolean {
  const normHaystack = normalize(haystack);
  const normNeedle = normalize(needle);
  if (!normNeedle) return false;
  // Match as word or substring with stem consideration
  return normHaystack.includes(normNeedle);
}

export function validateRollcall(slots: RollcallSlot[], segments: RollcallSegment[]): RollcallValidationResult {
  const totalCount = slots.length;
  if (totalCount === 0) {
    return {
      verified: "ok",
      summary: "Recognized 0 of 0 — all good",
      recognizedCount: 0,
      totalCount: 0,
      problems: [],
    };
  }

  const problems: RollcallValidationProblem[] = [];

  // Identify duplicate character names (80/20 rule: disable text matching for duplicates)
  const nameCounts = new Map<string, number>();
  for (const s of slots) {
    if (!s.isHost) {
      const key = normalize(s.characterName);
      nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
    }
  }
  const duplicateCharacterNames = new Set<string>(
    Array.from(nameCounts.entries())
      .filter(([, count]) => count > 1)
      .map(([name]) => name),
  );

  // Group segments by slot time window
  const slotData = slots.map((slot) => {
    // A segment overlaps a slot if its interval intersects [slot.startTime, slot.endTime]
    const matchingSegments = segments.filter(
      (seg) => Math.max(seg.start, slot.startTime) < Math.min(seg.end, slot.endTime),
    );
    const combinedText = matchingSegments.map((s) => s.text).join(" ").trim();

    // Calculate primary speaker
    const speakerDurations = new Map<number, number>();
    for (const seg of matchingSegments) {
      if (seg.speaker !== undefined) {
        const overlap = Math.max(0, Math.min(seg.end, slot.endTime) - Math.max(seg.start, slot.startTime));
        speakerDurations.set(seg.speaker, (speakerDurations.get(seg.speaker) ?? 0) + overlap);
      }
    }
    let primarySpeaker: number | undefined;
    let maxDur = -1;
    for (const [spk, dur] of speakerDurations) {
      if (dur > maxDur) {
        maxDur = dur;
        primarySpeaker = spk;
      }
    }

    return {
      slot,
      segments: matchingSegments,
      combinedText,
      primarySpeaker,
    };
  });

  // Track recognized slots
  const unrecognizedSlotIds = new Set<string>();

  for (const { slot, combinedText } of slotData) {
    if (!combinedText) {
      unrecognizedSlotIds.add(slot.characterId);
      problems.push({
        kind: "unrecognized",
        slotId: slot.characterId,
        slotName: slot.characterName,
        message: `Could not make out the slot for ${slot.characterName} — too quiet or too short a phrase. Speak closer to the microphone`,
      });
      continue;
    }

    const isDuplicate = !slot.isHost && duplicateCharacterNames.has(normalize(slot.characterName));

    if (slot.isHost) {
      // Host: check for the Russian host cues ("ведущ" = host, "мастер" = game master), host's character name, or player name
      const hostMatched =
        containsWord(combinedText, "ведущ") ||
        containsWord(combinedText, "мастер") ||
        containsWord(combinedText, slot.characterName) ||
        (slot.playerName && containsWord(combinedText, slot.playerName));

      if (!hostMatched) {
        unrecognizedSlotIds.add(slot.characterId);
        problems.push({
          kind: "unrecognized",
          slotId: slot.characterId,
          slotName: slot.characterName,
          message: `Could not make out the slot for ${slot.characterName} — too quiet or too short a phrase. Speak closer to the microphone`,
        });
      }
    } else if (!isDuplicate) {
      // Normal character with unique name: check if text has the character name
      const nameMatched = containsWord(combinedText, slot.characterName);
      if (!nameMatched) {
        // Did it mention another character's name?
        const otherSlot = slots.find(
          (s) => !s.isHost && s.characterId !== slot.characterId && containsWord(combinedText, s.characterName),
        );
        if (otherSlot) {
          unrecognizedSlotIds.add(slot.characterId);
          problems.push({
            kind: "wrong_name",
            slotId: slot.characterId,
            slotName: slot.characterName,
            message: `In the slot for ${slot.characterName}, «${otherSlot.characterName}» was heard — wrong turn?`,
          });
        } else {
          unrecognizedSlotIds.add(slot.characterId);
          problems.push({
            kind: "unrecognized",
            slotId: slot.characterId,
            slotName: slot.characterName,
            message: `Could not make out the slot for ${slot.characterName} — too quiet or too short a phrase. Speak closer to the microphone`,
          });
        }
      }
    }
  }

  // Check for voices merged (two slots with the same primary speaker)
  const seenSpeakers = new Map<number, RollcallSlot>();
  for (const { slot, primarySpeaker } of slotData) {
    if (primarySpeaker === undefined) continue;
    if (seenSpeakers.has(primarySpeaker)) {
      const prior = seenSpeakers.get(primarySpeaker)!;
      problems.push({
        kind: "voices_merged",
        slotIds: [prior.characterId, slot.characterId],
        message: `The voices of ${prior.characterName} and ${slot.characterName} aren't distinguishable — the model thinks they're the same person. Re-record one of them, a bit louder/closer`,
      });
    } else {
      seenSpeakers.set(primarySpeaker, slot);
    }
  }

  // Check for extra voices (more speaker labels than slots)
  const allSpeakers = new Set<number>();
  for (const seg of segments) {
    if (seg.speaker !== undefined) allSpeakers.add(seg.speaker);
  }
  if (allSpeakers.size > slots.length) {
    problems.push({
      kind: "extra_voice",
      message: `Heard ${allSpeakers.size} voices for ${slots.length} people — maybe someone spoke twice, or there was background chatter`,
    });
  }

  // Check for unknown names: informative hint only, not an error
  // Look for Russian self-intro patterns like "меня зовут X" ("my name is X") or "я X" ("I am X").
  // Intentional Russian: the self-intro cues are language-specific and must stay in Cyrillic.
  for (const { slot, combinedText } of slotData) {
    const match = combinedText.match(/(?:меня зовут|я)\s+([А-Яа-яA-Za-z]+)/i);
    if (match) {
      const spokenName = match[1];
      const normSpoken = normalize(spokenName);
      // Skip common grammatical words (Russian: host, game master, "here", "I play", "as")
      const ignoreWords = new Set(["ведущий", "ведущая", "мастер", "тут", "здесь", "играю", "за"]);
      if (!ignoreWords.has(normSpoken)) {
        const matchesAnyCharacter = slots.some((s) => containsWord(s.characterName, spokenName));
        const matchesAnyPlayer = slots.some((s) => s.playerName && containsWord(s.playerName, spokenName));
        if (!matchesAnyCharacter && !matchesAnyPlayer) {
          problems.push({
            kind: "unknown_name",
            slotId: slot.characterId,
            slotName: slot.characterName,
            isHint: true,
            message: `«${spokenName}» was heard, but there's no such player in the roster — who is this?`,
          });
        }
      }
    }
  }

  const blockingProblems = problems.filter((p) => !p.isHint);
  const recognizedCount = totalCount - unrecognizedSlotIds.size;
  const isOk = blockingProblems.length === 0;

  return {
    verified: isOk ? "ok" : "failed",
    summary: isOk
      ? `Recognized ${recognizedCount} of ${totalCount} — all good`
      : `Problems detected recognizing the voice check-in (${recognizedCount} of ${totalCount})`,
    recognizedCount,
    totalCount,
    problems,
  };
}
