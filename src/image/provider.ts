export interface ReferenceImage {
  path: string;
  mimeType: string;
}

/**
 * Aspect ratios the OpenRouter images endpoint accepts for the configured
 * image model. Sourced per-preset (src/image/style-presets.ts), never a
 * fixed literal — see the per-preset aspect design doc §5.2.
 */
export type AspectRatio = "16:9" | "3:2";

export interface GenerateImageRequest {
  prompt: string;
  aspectRatio: AspectRatio;
  /**
   * Visual references passed as `input_references`, in this order. Built by
   * src/image/reference-set.ts: per-character crops first (one per present
   * character that has one), then the campaign group photo. The prompt's
   * closing instruction (compose-prompt.ts) explains which image is who, so
   * the order here must match the order the composer was told about.
   */
  referenceImages?: ReferenceImage[];
  /** Stable pseudonymous account identifier for OpenRouter's `user` field. */
  openRouterUser?: string;
  /**
   * Only sent when the configured model's capability table
   * (src/image/model-capabilities.ts) marks the field supported. No caller
   * passes these yet; the seam exists so a future model swap needs no code
   * change beyond the capability table.
   */
  negativePrompt?: string;
  seed?: number;
  /** App-level owner seam (identity.ts) — resolved to a BYOK key when the account has one connected (src/byok/resolver.ts), else the platform key. */
  ownerId?: string;
}

export interface GenerateImageResult {
  imageBuffer: Buffer;
  mimeType: string;
  /** Model id actually used for this call (present on real generateImage calls; optional so existing test fakes remain valid). */
  model?: string;
  /** OpenRouter's real billed `usage.cost` for this call, USD. `null` = the provider didn't report a cost (unknown), never a price-list estimate. Optional so existing test fakes remain valid. */
  costUsd?: number | null;
}

export interface ImageProvider {
  generateImage(request: GenerateImageRequest): Promise<GenerateImageResult>;
}
