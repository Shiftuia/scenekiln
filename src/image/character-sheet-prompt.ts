import type { ResolvedStyle } from "./style-presets.js";

/** OpenRouter images endpoint aspect ratio for a character sheet — wide enough for front + three-quarter + full-body poses side by side (see the character-consistency research note, point 3). */
export const CHARACTER_SHEET_ASPECT_RATIO = "3:2" as const;

function sentence(text: string): string {
  const t = text.trim().replace(/\s+/g, " ");
  if (!t) return "";
  return /[.!?]$/.test(t) ? t : `${t}.`;
}

/** Deliberately decontextualized (plain grey background, no world/lighting mood) — this is a reference asset, not a scene. */
const SHEET_FRAMING =
  "Character reference sheet: a front view and a three-quarter view, head-and-shoulders, plus one full-body pose, all on a single image. Plain neutral grey background, even soft studio light, the same outfit in every pose. No other people in the image. No text, captions, or watermark.";

export interface CharacterSheetPromptInput {
  /** Short generic identifying phrase (CampaignCharacter.anchor) — used ahead of the full visual card when both are present. */
  anchor?: string;
  /** Full visual card (CampaignCharacter.visual) — used when there is no reference photo attached. */
  visual?: string;
  /** Resolved campaign-level style (src/image/style-presets.ts resolveStyle) — the same style block a generated scene gets. */
  style: ResolvedStyle;
  /** True when the character's own reference photo is attached as input_references[0]. */
  photoReference?: boolean;
}

/**
 * Builds the prompt for a one-off "character sheet" reference generation
 * (research note point 3): from a photo ("this exact person from image 1,
 * redraw in <style>") or from text alone (anchor + visual card) when the
 * character has no photo. Deterministic and code-owned, same pattern as
 * compose-prompt.ts's composeImagePrompt — no LLM writes this prompt.
 */
export function composeCharacterSheetPrompt(input: CharacterSheetPromptInput): string {
  const blocks: string[] = [];
  const opener = input.style.styleOpener?.trim();
  if (opener) blocks.push(sentence(opener));
  blocks.push(SHEET_FRAMING);

  const anchor = input.anchor?.trim();
  const visual = input.visual?.trim();
  const identity = input.photoReference
    ? `This exact person from image 1 — keep their face, build, hair and outfit exactly; redraw as a character sheet in the target style.${anchor ? ` Signature: ${anchor}.` : ""}`
    : [anchor ? sentence(anchor) : "", visual ? sentence(visual) : ""].filter(Boolean).join(" ");
  if (identity.trim()) blocks.push(identity.trim());

  const style = input.style.styleBlock?.trim();
  if (style) blocks.push(style);

  return blocks.join("\n\n");
}
