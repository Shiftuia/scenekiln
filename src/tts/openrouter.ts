import { openRouterClient } from "../openrouter/client.js";
import type { SynthesizeSpeechRequest, SynthesizeSpeechResult, TtsProvider } from "./provider.js";
import { usdToMicros } from "../costs/money.js";

/**
 * OpenRouter /audio/speech wrapper. One instance per model — RecapGenerator
 * (src/recap/recap-generator.ts) owns the primary/fallback retry sequence,
 * this class just knows how to call one model.
 *
 * Cost is not computed locally: OpenRouter's TTS pricing isn't a fixed
 * $/char rate reliable enough to derive client-side (see the decision doc's
 * measured-not-estimated methodology), so this reads back the actual billed
 * amount from GET /api/v1/generation using the x-generation-id response
 * header. That lookup is best-effort — a failure to read cost back must
 * never fail the synthesis itself (see openRouterClient.getGenerationCost).
 */
export class OpenRouterTtsProvider implements TtsProvider {
  constructor(
    private readonly apiKey: string,
    private readonly model: string,
  ) {}

  async synthesize(request: SynthesizeSpeechRequest): Promise<SynthesizeSpeechResult> {
    // Storyteller framing: OpenRouter's /audio/speech only documents a
    // provider.options passthrough for openai and azure adapters (see
    // https://openrouter.ai/docs/guides/overview/multimodal/tts) — x-ai and
    // google aren't in that list. x-ai/grok-voice accepts an out-of-band
    // `provider.options.xai.instructions` field regardless (observed
    // working, kept as-is). Google's Gemini TTS has no such side channel
    // through this endpoint; Google's own Cloud TTS docs document
    // "{prompt}: {text}" as the input shape when style and text share one
    // field (https://docs.cloud.google.com/text-to-speech/docs/gemini-tts),
    // so for google/ models the instructions are prepended into `input`
    // itself rather than dropped.
    const input = request.instructions && this.model.startsWith("google/")
      ? `${request.instructions}: ${request.text}`
      : request.text;
    const body: Record<string, unknown> = {
      model: this.model,
      input,
      voice: request.voice,
      response_format: request.responseFormat ?? "mp3",
    };
    if (request.instructions && this.model.startsWith("x-ai/")) {
      body.provider = { options: { xai: { instructions: request.instructions } } };
    }

    const { buffer, contentType, generationId } = await openRouterClient.synthesizeSpeech(this.apiKey, body);
    if (buffer.length === 0) {
      throw new Error(`TTS model ${this.model} returned no audio data`);
    }

    const reportedUsd = generationId ? await openRouterClient.getGenerationCost(this.apiKey, generationId) : undefined;
    const costUsd = reportedUsd === undefined ? undefined : usdToMicros(reportedUsd) / 1_000_000;

    return {
      audioBuffer: buffer,
      mimeType: contentType.split(";")[0].trim() || "audio/mpeg",
      model: this.model,
      costUsd,
    };
  }
}
