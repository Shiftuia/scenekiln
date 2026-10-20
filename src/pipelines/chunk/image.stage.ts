import type { ImageProvider, ReferenceImage, GenerateImageResult, GenerateImageRequest } from "../../image/provider.js";
import { isModerationError, sanitizeImagePromptDetailed } from "../../image/prompt-sanitizer.js";
import type { Stage, StageRunResult } from "../core/stage.js";
import type { StageContext } from "../core/context.js";

export interface ImageStageInput {
  chunkId: string;
  prompt: string;
  aspectRatio: GenerateImageRequest["aspectRatio"];
  referenceImages: ReferenceImage[];
  openRouterUser: string;
  ownerId: string | undefined;
  allowBlood: boolean;
  seed?: number;
}

export interface ImageStageOutput {
  result: GenerateImageResult;
  /**
   * Set only when the provider's first attempt was rejected by moderation
   * and a stricter-sanitized retry succeeded — chunk-processor.ts persists
   * this onto the chunk's composedImagePrompt itself (a real state update,
   * not something a Stage's run() does on its own; see stage.ts's doc
   * comment) so the inspector still shows the prompt actually sent.
   */
  sanitizedPrompt?: string;
}

const SANITIZED_PROMPT_KEY = Symbol("sanitizedPrompt");

/**
 * A retry that fails on its second (sanitized) attempt still needs its
 * composedImagePrompt update applied — the pre-Stage code applied it right
 * before the second attempt, so it stuck even on total failure. Stashed on
 * the thrown error (rather than changed error shape/instanceof) so
 * chunk-processor's existing `err instanceof ProviderCostError` handling is
 * untouched.
 */
function attachSanitizedPrompt(err: unknown, sanitizedPrompt: string): void {
  if (err && typeof err === "object") (err as Record<symbol, string>)[SANITIZED_PROMPT_KEY] = sanitizedPrompt;
}

export function sanitizedPromptFromError(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  return (err as Record<symbol, string | undefined>)[SANITIZED_PROMPT_KEY];
}

/**
 * Generates one scene image with a single moderation-triggered fallback:
 * if the provider rejects the prompt as graphic/explicit, sanitize it once
 * more (stricter tier) and retry exactly once with the milder version. Any
 * other error, or a second moderation rejection after the sanitized retry,
 * propagates — at most one sanitize + one retry, never a progressive
 * multi-round softening loop (see prompt-sanitizer.ts's doc comment).
 * Runs as ONE stage attempt (one runStage call, one settle/cost record)
 * even when it makes two provider calls internally — chunk-processor's
 * spend-gate reserve covers both, matching the pre-Stage behaviour exactly.
 */
export function makeImageStage(image: ImageProvider): Stage<ImageStageInput, ImageStageOutput> {
  return {
    pipeline: "chunk",
    id: "image",
    version: "1",
    async run(input, ctx: StageContext): Promise<StageRunResult<ImageStageOutput>> {
      const { chunkId, prompt, aspectRatio, referenceImages, openRouterUser, ownerId, allowBlood, seed } = input;
      try {
        const result = await image.generateImage({ prompt, aspectRatio, referenceImages, openRouterUser, ownerId, seed });
        return { output: { result }, model: result.model ?? null, costUsd: result.costUsd };
      } catch (err) {
        if (!isModerationError(err)) throw err;

        const retry = sanitizeImagePromptDetailed(prompt, "moderation-retry", allowBlood);
        const sanitizedPrompt = retry.prompt;
        if (!retry.replaced.length || sanitizedPrompt === prompt) {
          // Nothing to soften — retrying the identical prompt would just fail
          // the same way, so surface the original moderation error as-is.
          throw err;
        }

        ctx.logger(
          `Image prompt for ${chunkId} was blocked by content moderation; retrying once with a stricter sanitize (replaced: ${retry.replaced.map((t) => `"${t}"`).join(", ")})`,
          "warn",
        );
        ctx.logger(`Sanitized image prompt for ${chunkId}: ${sanitizedPrompt}`);
        try {
          const result = await image.generateImage({ prompt: sanitizedPrompt, aspectRatio, referenceImages, openRouterUser, ownerId, seed });
          return { output: { result, sanitizedPrompt }, model: result.model ?? null, costUsd: result.costUsd };
        } catch (retryErr) {
          if (isModerationError(retryErr)) {
            ctx.logger(`Sanitized retry for ${chunkId} was also blocked by content moderation; giving up on this chunk's image`, "error");
          }
          attachSanitizedPrompt(retryErr, sanitizedPrompt);
          throw retryErr;
        }
      }
    },
  };
}
