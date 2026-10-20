/**
 * Per-model image-generation capabilities. RA-7: flux.2-pro takes no
 * negative_prompt — a literal negative prompt isn't supported by the model
 * and negative phrasing folded into the positive prompt tends to inject
 * the named concept instead of suppressing it. Unknown models default to
 * unsupported (fail closed) so a config typo can't silently start sending
 * a field the provider rejects.
 *
 * Seed (the project's decision, 2026-09-26): seedream-5-0-lite's own OpenRouter
 * endpoint lists `seed` as a supported boolean parameter (openrouter.ai/
 * bytedance-seed/seedream-5-0-lite, checked 2026-09-26) — this table
 * previously marked it unsupported from an earlier read of that page;
 * corrected here. flux.2-pro's endpoint (openrouter.ai/black-forest-labs/
 * flux.2-pro/api) also documents `seed` as accepted.
 */
export interface ImageModelCapabilities {
  negativePrompt: boolean;
  seed: boolean;
  /** Seedream's `resolution` tier field ("1K"/"2K"/"4K"). flux.2 has no such field — OpenRouter ignores width/height on it instead. */
  resolution: boolean;
  /**
   * Max `input_references` entries the model's OpenRouter endpoint accepts
   * (openrouter.ai/<model>/api "Supported Parameters", checked 2026-10-01).
   * Used by reference-set.ts to trim when the focal-cap flag is off and a
   * present-but-large party would otherwise exceed it. Unknown models get a
   * conservative default (the lowest known limit across supported models)
   * rather than failing closed to near-zero — unlike negativePrompt/seed/
   * resolution, sending too many references is a provider-side 400, not a
   * silent misbehaviour, so a cautious non-zero default is safe here.
   */
  maxReferences: number;
}

const UNSUPPORTED: ImageModelCapabilities = { negativePrompt: false, seed: false, resolution: false, maxReferences: 4 };

const CAPABILITIES: Record<string, ImageModelCapabilities> = {
  "black-forest-labs/flux.2-pro": { negativePrompt: false, seed: true, resolution: false, maxReferences: 8 },
  "bytedance-seed/seedream-5-0-lite": { negativePrompt: false, seed: true, resolution: true, maxReferences: 14 },
  // Per OpenRouter's flux.2-klein-4b "Supported Parameters" table (openrouter.ai/black-forest-labs/flux.2-klein-4b/api,
  // checked 2026-09-25): seed is supported; negative_prompt and a resolution-tier field are not
  // listed there (klein's own width/height params aren't exposed through this app's request
  // shape) — both fail closed per this table's stated default.
  "black-forest-labs/flux.2-klein-4b": { negativePrompt: false, seed: true, resolution: false, maxReferences: 4 },
};

export function getImageModelCapabilities(model: string): ImageModelCapabilities {
  return CAPABILITIES[model] ?? UNSUPPORTED;
}
