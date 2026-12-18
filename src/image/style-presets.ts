/**
 * Single source of truth for the image style preset catalog and resolution.
 * Spec: the operator's style-presets design note (v1, not in this repository).
 *
 * No sampler/steps/CFG/negative-prompt/aspectRatio/modelOverride fields:
 * the OpenRouter image request body is {model, prompt, aspect_ratio, n,
 * input_references}, Flux has no negative-prompt input, and per-preset
 * aspect ratio resolution is out of scope here (owned by the per-preset
 * aspect-ratio work) — every preset is 16:9 in v1, fixed at the call site. Do not
 * add such fields here without a real consumer.
 */

export interface StylePreset {
  /** Stable, persisted, never renamed. */
  id: string;
  label: string;
  /** One line shown under the label in the picker. */
  description: string;
  /** Short "medium" line that opens the whole prompt, e.g. "A live-action film still." First words carry the most weight for the image model. */
  medium: string;
  /** The style block injected verbatim as the prompt's closing paragraph. */
  fragment: string;
  /** Short line handed to the prompt-writer LLM as styleHints — NOT the full fragment (see scene-analysis.ts PromptWriterInput). */
  toneHint: string;
  /** Picker ordering. */
  order: number;
}

export const DEFAULT_STYLE_PRESET_ID = "cinematic";
export const CUSTOM_STYLE_PRESET_ID = "custom";
export const CUSTOM_STYLE_MAX_CHARS = 500;

/**
 * Pre-audit fragment, kept byte-identical ONLY for
 * migrateLegacyStylePrompt's byte-comparison against old campaign rows —
 * never used to render a new prompt. See CINEMATIC_FRAGMENT for the current
 * text actually injected by the `cinematic` preset.
 */
export const LEGACY_CINEMATIC_FRAGMENT =
  "Photorealistic live-action fantasy film still, shot on 35mm anamorphic. Grounded high-fantasy realism: natural anatomy, real skin and fabric textures, practical costumes. Natural cinematic lighting with atmospheric depth, subtle film grain, earthy slightly muted colour grade. Premium big-budget cinematography.";

/**
 * Rewritten per an image-prompt audit to name concrete camera/lens/
 * grade parameters instead of adjectives like "cinematic" — those read as
 * key-art/render cues to seedream rather than live-action ones. Appended
 * last in the prompt (see compose-prompt.ts), after `medium` opens it.
 */
export const CINEMATIC_FRAGMENT =
  "Style: a frame from a live-action fantasy feature film, shot on an ARRI Alexa with a 40mm anamorphic lens at T2.8. Shallow depth of field: the main subject in crisp focus, the background falling off into soft focus with oval bokeh. Motivated light from one main source with soft falloff and deep natural shadows, light haze in the air. Kodak Vision3 500T film look: fine grain, gentle contrast, desaturated earthy palette with cool shadows and warm skin tones. Real skin with pores and imperfections, worn fabric, scuffed leather and dented metal, a practical physical set.";

/** Render-style presets only — `custom` is handled separately since its fragment/toneHint are computed from user text at resolution time. */
export const STYLE_PRESETS: readonly StylePreset[] = [
  {
    id: "cinematic",
    label: "Cinematic (default)",
    description: "Photoreal live-action film still, grounded and filmic.",
    medium: "A live-action film still.",
    fragment: CINEMATIC_FRAGMENT,
    toneHint: "grounded photoreal cinema, natural light, muted earthy grade",
    order: 1,
  },
  {
    id: "dark_fantasy",
    label: "Dark Fantasy",
    description: "Low-key, heavy shadows, cold desaturated grimness.",
    medium: "A live-action film still.",
    fragment:
      "Photoreal dark-fantasy film still, shot on 35mm with a fast prime. Low-key lighting: a single hard practical source, deep crushed shadows, strong chiaroscuro falloff, thick haze and drifting smoke catching the light. Cold desaturated grade, steel and ember tones, heavy grain. Weathered, grim and oppressive atmosphere.",
    toneHint: "grim low-key photoreal, single hard light source, cold desaturated",
    order: 2,
  },
  {
    id: "painted_fantasy",
    label: "Painted Fantasy",
    description: "Classic oil-painted rulebook illustration.",
    medium: "A classic oil painting.",
    fragment:
      "Classic fantasy oil painting on canvas. Visible loaded brushwork, impasto highlights, soft blended edges in shadow, warm glazed underpainting showing through. Rich saturated earth palette with gold and deep crimson accents, luminous warm key light and painterly atmospheric perspective. Traditional printed-rulebook illustration finish.",
    toneHint: "traditional oil painting, warm rich palette, painterly light",
    order: 3,
  },
  {
    id: "watercolor",
    label: "Ink & Watercolour",
    description: "Loose ink linework with soft watercolour washes.",
    medium: "An ink-and-watercolour illustration.",
    fragment:
      "Ink and watercolour illustration on cold-press paper. Loose confident pen linework with broken contour, translucent layered washes, wet-in-wet bleeding, visible paper tooth and pigment granulation, generous unpainted white space. Muted limited palette of two or three hues with one warm accent. Light, airy and hand-made.",
    toneHint: "loose ink and watercolour wash, limited muted palette, airy",
    order: 4,
  },
  {
    id: "comic",
    label: "Comic Book",
    description: "Bold inked panel art with flat colour.",
    medium: "A comic-book panel.",
    fragment:
      "Modern comic-book panel art. Bold confident black ink outlines of varying weight, heavy spotted blacks, cross-hatched shadow, flat cel colour fills with hard-edged shading and no gradients. Punchy high-saturation palette, strong rim light, halftone dot texture in the mid-tones. Graphic-novel print finish throughout.",
    toneHint: "inked comic panel, flat saturated cel colour, bold outlines",
    order: 5,
  },
  {
    id: "anime",
    label: "Anime",
    description: "Cel-animated anime film still.",
    medium: "An anime film still.",
    fragment:
      "Anime film still, cel-animation finish. Clean even line art, flat cel shading with crisp two-tone shadow separation, soft airbrushed gradient sky, hand-painted background layer with visible brush texture. Luminous bloom around light sources, lens flare, high-saturation clear palette. Feature-animation quality throughout.",
    toneHint: "cel-shaded anime film still, painted backgrounds, luminous bloom",
    order: 6,
  },
  {
    id: "storybook_ink",
    label: "Storybook Ink",
    description: "Engraved pen-and-ink plate with a single spot colour.",
    medium: "An antique pen-and-ink storybook plate.",
    fragment:
      "Antique pen-and-ink storybook plate. Dense engraved cross-hatching and stippling for all tone, fine steady contour lines, high-contrast black on warm aged paper with visible fibre and foxing. Near-monochrome sepia with one restrained spot colour. Woodcut-era printed-book texture, slight ink bleed at the line edges.",
    toneHint: "engraved pen-and-ink plate, sepia monochrome, cross-hatched tone",
    order: 7,
  },
];

/** What the UI picker fetches — id/label/description/order only, in catalog order with `custom` always last. */
export interface StylePresetSummary {
  id: string;
  label: string;
  description: string;
  order: number;
}

export const CUSTOM_STYLE_PRESET_SUMMARY: StylePresetSummary = {
  id: CUSTOM_STYLE_PRESET_ID,
  label: "Custom (advanced)",
  description: "Write your own style direction. Quality is not guaranteed.",
  order: 99,
};

/** Preset list for the API/UI, `custom` always last regardless of STYLE_PRESETS order. */
export function listStylePresets(): StylePresetSummary[] {
  return [
    ...[...STYLE_PRESETS].sort((a, b) => a.order - b.order).map(({ id, label, description, order }) => ({ id, label, description, order })),
    CUSTOM_STYLE_PRESET_SUMMARY,
  ];
}

function findPreset(id: string): StylePreset | undefined {
  return STYLE_PRESETS.find((p) => p.id === id);
}

/** A level's raw style selection (campaign or session), as persisted. */
export interface StyleSelection {
  stylePresetId?: string;
  styleCustomText?: string;
}

export interface ResolvedStyle {
  presetId: string;
  /** Which level actually supplied this result. "fallback" = neither level had a usable selection. */
  source: "session" | "campaign" | "fallback";
  /** Short "medium" line that should open the prompt (see compose-prompt.ts's styleOpener). Absent for `custom` (its whole text goes in styleBlock instead). */
  styleOpener?: string;
  /** Fragment/custom text, ready to inject as the prompt's closing style paragraph. */
  styleBlock: string;
  /** Short line for the prompt-writer LLM — never the full fragment (see spec §5). */
  toneHint: string;
}

function fallbackResolution(source: ResolvedStyle["source"]): ResolvedStyle {
  const cinematic = findPreset(DEFAULT_STYLE_PRESET_ID)!;
  return {
    presetId: cinematic.id,
    source,
    styleOpener: cinematic.medium,
    styleBlock: cinematic.fragment,
    toneHint: cinematic.toneHint,
  };
}

/**
 * Precedence: session.stylePresetId > campaign.stylePresetId > global
 * `cinematic` fallback (spec §4). Once a level's preset id wins, its
 * styleCustomText is used if (and only if) that id is `custom` — never mixed
 * with the other level's custom text. An unknown/removed preset id, or an
 * empty custom text, resolves straight to `cinematic` (not the next level)
 * with `onWarn` called so the caller can log it; this must never throw.
 */
export function resolveStyle(
  session: StyleSelection | undefined,
  campaign: StyleSelection | undefined,
  onWarn?: (message: string) => void,
): ResolvedStyle {
  const winner = session?.stylePresetId
    ? { selection: session, source: "session" as const }
    : campaign?.stylePresetId
      ? { selection: campaign, source: "campaign" as const }
      : undefined;
  if (!winner) return fallbackResolution("fallback");

  const { selection, source } = winner;
  const id = selection.stylePresetId!;

  if (id === CUSTOM_STYLE_PRESET_ID) {
    const text = selection.styleCustomText?.trim().slice(0, CUSTOM_STYLE_MAX_CHARS);
    if (text) {
      return {
        presetId: CUSTOM_STYLE_PRESET_ID,
        source,
        styleBlock: text,
        toneHint: text.slice(0, 120),
      };
    }
    onWarn?.(`Custom style at ${source} level is empty; falling back to ${DEFAULT_STYLE_PRESET_ID}.`);
    return fallbackResolution(source);
  }

  const preset = findPreset(id);
  if (preset) {
    return { presetId: preset.id, source, styleOpener: preset.medium, styleBlock: preset.fragment, toneHint: preset.toneHint };
  }
  onWarn?.(`Unknown style preset id "${id}" at ${source} level; falling back to ${DEFAULT_STYLE_PRESET_ID}.`);
  return fallbackResolution(source);
}

/**
 * Deterministic read-time migration for a legacy free-text `stylePrompt`
 * (spec §6) — no schema migration runner exists in this service, so this
 * mirrors campaign-manager.ts's migrateCharacter() pattern.
 */
export function migrateLegacyStylePrompt(legacyStylePrompt: string | undefined): { stylePresetId: string; styleCustomText?: string } {
  const normalized = legacyStylePrompt?.trim();
  if (!normalized || normalized === LEGACY_CINEMATIC_FRAGMENT) {
    return { stylePresetId: DEFAULT_STYLE_PRESET_ID };
  }
  return { stylePresetId: CUSTOM_STYLE_PRESET_ID, styleCustomText: legacyStylePrompt };
}
