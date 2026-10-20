import type { ReferenceImage } from "./provider.js";
import type { ReferenceSlot } from "./compose-prompt.js";
import { focalCharacters, namesMatch, type ComposeCharacter } from "./compose-prompt.js";
import type { CharacterAction, ReferenceMode } from "../types.js";

export type { ReferenceMode };

/** Roster entry as the reference assembler sees it. */
export interface ReferenceCharacter extends ComposeCharacter {
  /** Resolved, readable path of this character's own reference image (crop or manual upload), if any. */
  referenceCrop?: ReferenceImage;
}

export const REFERENCE_MODES: readonly ReferenceMode[] = ["group", "crops+group", "crops"];
export const DEFAULT_REFERENCE_MODE: ReferenceMode = "crops+group";

export interface ReferenceSet {
  /** What to send as input_references, in order. */
  images: ReferenceImage[];
  /** Matching description for the composer's closing instruction (same order). */
  slots: ReferenceSlot[];
}

/**
 * Builds the ordered reference list for one image request.
 *
 * Focal-eligible characters (position left/right/center; when
 * focalCapEnabled, scene-analysis.ts's enforceFocalCap already limited this
 * to focalCapMax — see composeOptions.focalCapMax) get a personal reference
 * image — background party members and a character currently in a
 * non-humanoid form (their personal photo shows their usual body, which
 * would fight the image model's own rendering of the described form; see
 * the character-consistency audit) get no image, only the
 * written visual card.
 *
 * `maxReferences` (the configured image model's input_references limit,
 * src/image/model-capabilities.ts) trims any excess — this matters with
 * the focal cap OFF, where every present character can be focal-eligible
 * and a big party can exceed the model's limit. Trimming follows
 * `priorityOrder` (the same rotation priority the prompt-writer used, see
 * src/llm/focal-rotation.ts computeFocalPriority) rather than roster
 * order, so the same character isn't always the one silently dropped.
 * `priorityOrder` absent/incomplete falls back to roster order for
 * whichever names it doesn't rank.
 *
 * Variant B intentionally sends only a present character's own image. The
 * campaign photo remains a required campaign/display artifact, but is never
 * mixed into an untyped input_references array where it could override a
 * character's identity. Characters without a personal image use their
 * generated textual visual card only.
 */
export function buildReferenceSet(
  input: {
    mode?: ReferenceMode;
    roster: ReferenceCharacter[];
    present: ComposeCharacter[];
    characterActions?: CharacterAction[];
    groupPhoto?: ReferenceImage;
    maxReferences?: number;
    priorityOrder?: string[];
  },
): ReferenceSet {
  // `mode` and `groupPhoto` are accepted for legacy campaign records and
  // callers, but Variant B deliberately never attaches the group photo.
  const focal = focalCharacters(input.present, input.characterActions);
  let eligible = input.roster.filter((c) => {
    if (!c.referenceCrop) return false;
    if (!focal.some((p) => namesMatch(p.name, c.name))) return false;
    const form = input.characterActions?.find((a) => namesMatch(a.name, c.name))?.form;
    return !form?.trim();
  });

  if (input.maxReferences !== undefined && eligible.length > input.maxReferences) {
    const rank = (name: string) => {
      const idx = input.priorityOrder?.findIndex((p) => namesMatch(p, name)) ?? -1;
      return idx === -1 ? Number.MAX_SAFE_INTEGER : idx;
    };
    eligible = [...eligible].sort((a, b) => rank(a.name) - rank(b.name)).slice(0, input.maxReferences);
  }

  const images: ReferenceImage[] = [];
  const slots: ReferenceSlot[] = [];
  for (const c of eligible) {
    images.push(c.referenceCrop!);
    slots.push({ kind: "character", name: c.name });
  }

  return { images, slots };
}
