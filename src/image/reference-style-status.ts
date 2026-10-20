import { hashStyleFragment } from "./image-recorder.js";
import type { ResolvedStyle } from "./style-presets.js";
import type { CharacterReferenceSource, ReferenceStyleStatusKind } from "../types.js";

export interface ReferenceStyleStatus {
  kind: ReferenceStyleStatusKind;
  /** Only set for "out_of_style" — the style preset id it was actually generated in, for the "Generated in another style: X" caption. */
  generatedStylePresetId?: string;
}

export interface ActiveReferenceStyleInput {
  source: CharacterReferenceSource;
  stylePresetId?: string;
  styleFragmentHash?: string;
}

/**
 * Whether a character's active reference image matches a resolved style
 * (campaign or, once a session-level override lands, session).
 * Per the card's rule: a `generated`/`stylized` version is "in style" only
 * when its stored style_fragment_hash equals the resolved style's own hash
 * (custom style: hash of the custom text, same hashStyleFragment used when
 * the version was recorded). An `uploaded`/`crop` source never claimed to
 * match any style — reported as `own_photo`, not `out_of_style`, so the UI
 * says "your photo, not fitted to style" rather than a false mismatch.
 */
export function referenceStyleStatus(active: ActiveReferenceStyleInput | undefined, resolvedStyle: ResolvedStyle): ReferenceStyleStatus {
  if (!active) return { kind: "no_reference" };
  if (active.source === "uploaded" || active.source === "crop") return { kind: "own_photo" };
  const expectedHash = hashStyleFragment(resolvedStyle.styleBlock);
  if (active.styleFragmentHash && expectedHash && active.styleFragmentHash === expectedHash) return { kind: "in_style" };
  return { kind: "out_of_style", generatedStylePresetId: active.stylePresetId };
}
