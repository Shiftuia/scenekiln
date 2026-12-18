import type { CharacterAction } from "../types.js";

/**
 * Roster entry as the composer sees it. `visual` is the canonical English
 * appearance card (see CampaignCharacter.visual); `photoLocation` is a short
 * free-text hint of where the character is in the campaign reference photo;
 * `anchor` is a short generic noun phrase (e.g. "the dwarf", "the tall
 * half-elf woman") used instead of the full visual card once a personal
 * reference image is attached.
 */
export interface ComposeCharacter {
  name: string;
  visual?: string;
  photoLocation?: string;
  anchor?: string;
}

export interface ComposePromptInput {
  /** Short "medium" line that opens the whole prompt (e.g. "A live-action film still.") — see style-presets.ts resolveStyle(). First words carry the most weight for the image model, so the medium leads and the full style paragraph (styleBlock) is appended last. */
  styleOpener?: string;
  /** Resolved style block (fragment/custom text) from src/image/style-presets.ts resolveStyle() — appended as the prompt's closing paragraph. */
  styleBlock?: string;
  /**
   * Scene direction from the prompt-writer (shot/environment/lighting/focal
   * point, see llm/scene-analysis.ts renderSceneDirection): composition,
   * environment, lighting, camera. Never character looks.
   */
  scene: string;
  /** Full campaign roster (with visual cards). */
  roster: ComposeCharacter[];
  /**
   * Names the analysis says are on screen (current_scene.characters_present).
   * Loosely matched against roster names because the LLM may abbreviate or
   * decline a name. Empty/undefined = every roster character (the analyst's
   * default-presence rule already keeps the GM out of the roster's party).
   */
  presentNames?: string[];
  /**
   * Structured per-character action/form/position list (from the
   * prompt-writer). When focalCapEnabled, at most focalCapMax characters
   * carry a non-"background" position (see enforceFocalCap in
   * scene-analysis.ts) — only those get an individual sentence and are
   * reference-eligible; everyone else is summarised as an unnamed,
   * faceless background presence. When the flag is off, every present
   * character with a non-"background" position gets its own sentence.
   */
  characterActions?: CharacterAction[];
  /**
   * "At most N faces" cap. Default false: the
   * defensive re-cap below is skipped and the background line (when
   * someone genuinely has no face this frame) doesn't forbid NPC faces.
   */
  focalCapEnabled?: boolean;
  focalCapMax?: number;
  /**
   * Legacy switch: "the campaign group photo is attached as the single
   * reference". Equivalent to `references: [{ kind: "group" }]`; ignored when
   * `references` is given.
   */
  hasReferencePhoto?: boolean;
  /**
   * What is attached as `input_references`, in attachment order (see
   * src/image/reference-set.ts): a personal crop for a focal character, or
   * the campaign group photo. Empty/undefined + no hasReferencePhoto = no
   * images attached, every character described from its visual card only.
   */
  references?: ReferenceSlot[];
}

/** One attached reference image, as the composer describes it to the image model. */
export type ReferenceSlot =
  | { kind: "character"; name: string }
  | { kind: "group" };

/**
 * Appended once a focal character is bound to the group photo slot — the
 * photo's own setting/pose must not leak into the new scene.
 */
const LOCATION_DISCLAIMER =
  "These locations describe the reference photo only — do not reproduce its setting, poses or props in the new scene.";

/** Positive-only: Flux/Seedream have no reliable negative-prompt input, and a listed forbidden concept ("no phones") tends to leak into the image instead of being excluded. */
const WORLD_ANCHOR =
  "A pre-industrial medieval dark-fantasy world: torchlight, lanterns and candles; wood, stone, iron and leather.";

function normalize(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Loose name match: exact (case-insensitive), or one contains the other, or
 * they share the first word (so "Mira" matches "Mira Thornfield", and "Old Harl the
 * Miller" matches "Old Harl"). Names shorter than 3 characters only match
 * exactly, to avoid accidental substring hits.
 */
export function namesMatch(a: string, b: string): boolean {
  const na = normalize(a);
  const nb = normalize(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (na.length < 3 || nb.length < 3) return false;
  if (na.includes(nb) || nb.includes(na)) return true;
  const fa = na.split(" ")[0];
  const fb = nb.split(" ")[0];
  return fa.length >= 3 && fa === fb;
}

/** Roster characters that are in the scene, in roster order. */
export function resolvePresent(roster: ComposeCharacter[], presentNames?: string[]): ComposeCharacter[] {
  if (!presentNames || presentNames.length === 0) return roster;
  return roster.filter((c) => presentNames.some((p) => namesMatch(p, c.name)));
}

function findAction(actions: CharacterAction[] | undefined, name: string): CharacterAction | undefined {
  return actions?.find((a) => namesMatch(a.name, name));
}

/**
 * The present characters the prompt-writer put in frame with a face
 * (position left/right/center) — the only ones described individually and
 * eligible for a personal reference photo. When `max` is given (the
 * focal-cap flag on), defensively re-capped here even
 * though scene-analysis.ts's enforceFocalCap already does it, so a caller
 * building references straight from raw character_actions (old persisted
 * data, tests) can't over-attach. `max` undefined (flag off) = no re-cap:
 * every character the writer gave a non-"background" position is focal.
 */
export function focalCharacters(present: ComposeCharacter[], actions: CharacterAction[] | undefined, max?: number): ComposeCharacter[] {
  const focal = present.filter((c) => {
    const position = findAction(actions, c.name)?.position;
    return Boolean(position) && position !== "background";
  });
  return max === undefined ? focal : focal.slice(0, max);
}

function sentence(text: string): string {
  const t = text.trim().replace(/\s+/g, " ");
  if (!t) return "";
  return /[.!?]$/.test(t) ? t : `${t}.`;
}

/** Capitalizes the first letter — actionText always opens a new sentence in the composed lines below. */
function capitalize(text: string): string {
  return text ? text[0].toUpperCase() + text.slice(1) : text;
}

function findReferenceIndex(references: ReferenceSlot[] | undefined, name: string): number | undefined {
  const idx = references?.findIndex((r) => r.kind === "character" && namesMatch(r.name, name));
  return idx !== undefined && idx >= 0 ? idx + 1 : undefined;
}

function groupReferenceIndex(references: ReferenceSlot[] | undefined): number | undefined {
  const idx = references?.findIndex((r) => r.kind === "group");
  return idx !== undefined && idx >= 0 ? idx + 1 : undefined;
}

/**
 * Builds the exact prompt sent to the image model. Deterministic and
 * code-owned: the LLM only supplies the scene direction and per-character
 * actions/positions; appearance comes from the fixed visual cards and
 * reference images, so identities can't drift from one image to the next.
 *
 * Layout: opener -> world anchor -> "Scene: ..." -> at most 2 individually
 * described focal characters (bound to their reference image when one is
 * attached) + one collective line for everyone else in the background ->
 * style paragraph last (first/last words carry the most weight for the
 * image model; the scene itself always comes before the style mood).
 *
 * No character's roster name is ever written into the prompt — image
 * models get nothing from a name, and a Cyrillic one is just noise tokens.
 */
export function composeImagePrompt(input: ComposePromptInput): string {
  const blocks: string[] = [];
  const opener = input.styleOpener?.trim();
  if (opener) blocks.push(sentence(opener));
  blocks.push(WORLD_ANCHOR);

  const scene = input.scene.trim();
  if (scene) blocks.push(`Scene: ${scene}`);

  const present = resolvePresent(input.roster, input.presentNames);
  const references = input.references ?? (input.hasReferencePhoto ? [{ kind: "group" } as const] : []);
  const focal = focalCharacters(present, input.characterActions, input.focalCapEnabled ? (input.focalCapMax ?? 2) : undefined);
  const background = present.filter((c) => !focal.includes(c));

  let usedGroupDisclaimer = false;
  const lines = focal.map((c) => {
    const action = findAction(input.characterActions, c.name);
    const position = action?.position ?? "center";
    const bits: string[] = [];
    if (action?.form?.trim()) bits.push(capitalize(sentence(`currently in the form of ${action.form.trim()} (not their usual body)`)));
    if (action?.action?.trim()) bits.push(capitalize(sentence(action.action.trim())));
    const actionText = bits.join(" ");

    const personalIdx = findReferenceIndex(references, c.name);
    const groupIdx = personalIdx === undefined ? groupReferenceIndex(references) : undefined;
    const imageNum = personalIdx ?? groupIdx;
    if (groupIdx !== undefined) {
      usedGroupDisclaimer = usedGroupDisclaimer || Boolean(c.photoLocation?.trim());
    }

    if (imageNum !== undefined) {
      const lead = c.anchor?.trim()
        ? `On the ${position}, ${c.anchor.trim()} (image ${imageNum})`
        : `On the ${position} (image ${imageNum})${c.visual?.trim() ? `: ${sentence(c.visual)}` : ""}`;
      return `${lead}${actionText ? (c.anchor?.trim() ? `: ${actionText}` : ` ${actionText}`) : ""} Keep face, build and costume exactly as in image ${imageNum}.`.replace(/\s+/g, " ").trim();
    }
    const visualSentence = c.visual?.trim() ? sentence(c.visual) : "";
    return `On the ${position}${visualSentence ? `: ${visualSentence}` : ""}${actionText ? ` ${actionText}` : ""}`.replace(/\s+/g, " ").trim();
  });

  if (background.length > 0) {
    lines.push(
      input.focalCapEnabled
        ? "Other present party members stay in the background, seen from behind or in shadow; no other faces are shown."
        : "Other present party members stay in the background, seen from behind or in shadow.",
    );
  }
  if (usedGroupDisclaimer) lines.push(LOCATION_DISCLAIMER);

  if (lines.length) blocks.push(lines.join(" "));

  const style = input.styleBlock?.trim();
  if (style) blocks.push(style);

  return blocks.join("\n\n");
}
