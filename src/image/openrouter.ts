import { readFile } from "node:fs/promises";
import { openRouterClient } from "../openrouter/client.js";
import { sniffImageMimeType } from "./mime.js";
import { getImageModelCapabilities } from "./model-capabilities.js";
import type { GenerateImageRequest, GenerateImageResult, ImageProvider } from "./provider.js";
import { ProviderCostError } from "../costs/provider-cost-error.js";
import { reportedUsdCost } from "../costs/money.js";

interface ImagesResponse {
  data?: { b64_json?: string; media_type?: string }[];
  /** OpenRouter always includes this now; usage.cost is the real billed amount for the image call. */
  usage?: { cost?: number };
}

/**
 * Exported for unit testing the capability-gated field inclusion without a network call.
 * `lookupCapabilities` is injectable so tests can exercise a fictional capable model
 * without polluting the real capability table.
 */
export function buildImageRequestBody(
  model: string,
  request: GenerateImageRequest,
  lookupCapabilities = getImageModelCapabilities,
): Record<string, unknown> {
  const capabilities = lookupCapabilities(model);
  const body: Record<string, unknown> = {
    model,
    prompt: request.prompt,
    aspect_ratio: request.aspectRatio,
    n: 1,
  };

  if (request.openRouterUser) {
    body.user = request.openRouterUser;
  }
  if (capabilities.negativePrompt && request.negativePrompt !== undefined) {
    body.negative_prompt = request.negativePrompt;
  }
  if (capabilities.seed && request.seed !== undefined) {
    body.seed = request.seed;
  }
  if (capabilities.resolution) {
    // "4K" is the decided tier for every preset (see the resolution decision
    // note) — not per-request, so no field on GenerateImageRequest for it.
    body.resolution = "4K";
  }

  return body;
}

export class OpenRouterImageProvider implements ImageProvider {
  constructor(
    /** Resolves the OpenRouter API key for a call: the account's own BYOK key when connected, else the platform key. Called fresh per request — never cached — so a disconnected BYOK key stops being used immediately. */
    private readonly getApiKey: (ownerId?: string) => Promise<string>,
    private readonly getModel: () => string,
  ) {}

  async generateImage(request: GenerateImageRequest): Promise<GenerateImageResult> {
    const model = this.getModel();
    const apiKey = await this.getApiKey(request.ownerId);
    const body = buildImageRequestBody(model, request);

    if (request.referenceImages?.length) {
      // Order matters: the prompt names "reference image 1..N" by position.
      body.input_references = await Promise.all(
        request.referenceImages.map(async (ref) => {
          const data = await readFile(ref.path, { encoding: "base64" });
          return { type: "image_url", image_url: { url: `data:${ref.mimeType};base64,${data}` } };
        }),
      );
    }

    const json = (await openRouterClient.generateImage(apiKey, body)) as ImagesResponse;
    const costUsd = reportedUsdCost(json.usage?.cost);
    const image = json.data?.[0];
    if (!image?.b64_json) {
      throw new ProviderCostError("Image generation returned no image data", model, costUsd);
    }

    const imageBuffer = Buffer.from(image.b64_json, "base64");

    return {
      imageBuffer,
      mimeType: sniffImageMimeType(imageBuffer) ?? image.media_type ?? "image/png",
      model,
      costUsd,
    };
  }
}
