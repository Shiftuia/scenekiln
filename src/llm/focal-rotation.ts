import type { CharacterFramePosition, VisualDirection } from "../types.js";

const FOCAL_SLOTS: readonly CharacterFramePosition[] = ["left", "right", "center"];

/**
 * Priority order for who should get a face this frame, used only when
 * focalCapEnabled: the subject/target of the chunk's
 * key action always wins (they have a non-empty current_action this
 * chunk), then anyone who has been background for 2+ consecutive frames
 * in a row, then everyone else in roster order as a stable tie-break.
 */
export function computeFocalPriority(
  present: { name: string; current_action?: string | null }[],
  backgroundStreaks: Record<string, number>,
): string[] {
  const names = present.map((c) => c.name);
  const subjects = present.filter((c) => c.current_action?.trim()).map((c) => c.name);
  const overdue = names.filter((n) => (backgroundStreaks[n] ?? 0) >= 2);
  const ordered: string[] = [];
  for (const n of [...subjects, ...overdue, ...names]) {
    if (!ordered.includes(n)) ordered.push(n);
  }
  return ordered;
}

/**
 * Deterministic swap-in applied after the prompt-writer response (only when
 * focalCapEnabled): ensures the top `max` names of `priority` hold a
 * non-background slot, swapping out the lowest-priority currently-focal
 * character (by `priority` rank, unranked = lowest) for each priority name
 * missing one. A name not present in `characters` at all is ignored.
 * Positions are reused from whoever is swapped out (or taken from an
 * unused left/right/center slot when the cap has room) so framing isn't
 * reshuffled more than necessary.
 */
export function applyFocalRotation(
  characters: VisualDirection["characters"],
  priority: string[],
  max: number,
): VisualDirection["characters"] {
  const currentFocal = characters.filter((c) => c.position && c.position !== "background");
  const wantedTop = priority.slice(0, max).filter((n) => characters.some((c) => c.name === n));
  const missing = wantedTop.filter((n) => !currentFocal.some((c) => c.name === n));
  if (!missing.length) return characters;

  const result = characters.map((c) => ({ ...c }));
  const usedPositions = new Set(currentFocal.map((c) => c.position));
  const freePositionPool = FOCAL_SLOTS.filter((p) => !usedPositions.has(p));
  const freeSlotsAvailable = Math.max(0, max - currentFocal.length);

  const priorityRank = (name: string) => {
    const idx = priority.indexOf(name);
    return idx === -1 ? Number.MAX_SAFE_INTEGER : idx;
  };
  // Swap-victim order: lowest priority (highest rank number) first.
  const swappable = currentFocal.filter((c) => !wantedTop.includes(c.name)).sort((a, b) => priorityRank(b.name) - priorityRank(a.name));

  let freeIdx = 0;
  for (const name of missing) {
    const target = result.find((c) => c.name === name);
    if (!target) continue;
    if (freeIdx < freeSlotsAvailable && freePositionPool[freeIdx]) {
      target.position = freePositionPool[freeIdx];
      freeIdx++;
      continue;
    }
    const victim = swappable.shift();
    if (!victim) continue;
    const victimEntry = result.find((c) => c.name === victim.name)!;
    target.position = victimEntry.position;
    victimEntry.position = "background";
  }
  return result;
}
