import type { ChunkRecord } from "../types.js";

export interface RecapEligibilityConfig {
  minImages: number;
  captionCoverageMin: number;
}

export interface RecapEligibility {
  eligible: boolean;
  recapEligible: boolean;
  imageCount: number;
  captionCoverage: number;
  /** Human-facing (Russian) reason the recap button is disabled — undefined when eligible. */
  recapIneligibleReason?: string;
}

export const DEFAULT_RECAP_ELIGIBILITY: RecapEligibilityConfig = { minImages: 1, captionCoverageMin: 0.5 };
export const DEFAULT_RECAP_MIN_IMAGES = DEFAULT_RECAP_ELIGIBILITY.minImages;
export const DEFAULT_RECAP_CAPTION_COVERAGE_MIN = DEFAULT_RECAP_ELIGIBILITY.captionCoverageMin;

export function computeRecapEligibility(
  sessionOrChunks: { chunks: Pick<ChunkRecord, "imagePath" | "recapCaption" | "offTopic">[] } | Pick<ChunkRecord, "imagePath" | "recapCaption" | "offTopic">[],
  configOrMinImages: RecapEligibilityConfig | number = DEFAULT_RECAP_ELIGIBILITY,
  captionCoverageMin: number = DEFAULT_RECAP_CAPTION_COVERAGE_MIN,
): RecapEligibility {
  const chunks = Array.isArray(sessionOrChunks) ? sessionOrChunks : sessionOrChunks.chunks;
  const config = typeof configOrMinImages === "number"
    ? { minImages: configOrMinImages, captionCoverageMin }
    : configOrMinImages;
  // Card 4 step 5: off_topic chunks never get generate_image=true (forced
  // off alongside in_game=false), so this filter is mostly defensive, but
  // an explicit exclusion here matches the same rule facts extraction uses
  // and survives any future path that sets imagePath independently of that.
  const imagedChunks = chunks.filter((chunk) => chunk.imagePath && !chunk.offTopic);
  const imageCount = imagedChunks.length;
  const capturedCount = imagedChunks.filter((chunk) => chunk.recapCaption?.trim()).length;
  const coverage = imageCount === 0 ? 0 : capturedCount / imageCount;
  const eligible = imageCount >= config.minImages && coverage >= config.captionCoverageMin;
  const recapIneligibleReason = eligible
    ? undefined
    : imageCount === 0
      ? "This session has no images for a recap."
      : `Only ${capturedCount} of ${imageCount} images have captions — need at least ${Math.ceil(imageCount * config.captionCoverageMin)}.`;
  return { eligible, recapEligible: eligible, imageCount, captionCoverage: coverage, recapIneligibleReason };
}
