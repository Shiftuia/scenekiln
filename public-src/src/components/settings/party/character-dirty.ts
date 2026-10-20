export interface CharacterFields {
  name: string;
  playerName?: string | null;
  description?: string | null;
  anchor?: string | null;
}

/**
 * Derives whether the character editor has unsaved changes compared to the baseline character.
 */
export function isCharacterDirty(
  current: CharacterFields,
  initial: CharacterFields,
): boolean {
  return (
    current.name !== initial.name ||
    (current.playerName || "") !== (initial.playerName || "") ||
    (current.description || "") !== (initial.description || "") ||
    (current.anchor || "") !== (initial.anchor || "")
  );
}

/**
 * Pure state transition for dirty ID sets in party appearance tabs.
 * Critical loop-breaker: if the id already has the requested dirty state,
 * returns the exact same Set reference `prev` without allocating a new Set,
 * preventing render storms where a new Set triggers consumer re-render -> effect -> loop.
 */
export function updateDirtyIds(prev: Set<string>, id: string, dirty: boolean): Set<string> {
  if (prev.has(id) === dirty) return prev;
  const next = new Set(prev);
  if (dirty) next.add(id);
  else next.delete(id);
  return next;
}
