import type { SynthesizeSpeechRequest, SynthesizeSpeechResult, TtsProvider } from "./provider.js";

/**
 * Wraps a primary and fallback TtsProvider. Both TTS vendors observed live
 * 502s during the decision-doc research (Grok twice on one input, MAI-
 * Voice-2 intermittently, before the Gemini-primary swap) — this is why the
 * recap decision doc requires a swappable provider AND asynchronous
 * generation with retry.
 *
 * OR-04: The caller (segment-audio) already runs its own retry loop with
 * backoff. Retrying the primary here multiplied calls (up to 9 provider calls
 * per segment). Try the primary once, then fall through directly to the fallback.
 */
export class FallbackTtsProvider implements TtsProvider {
  constructor(
    private readonly primary: TtsProvider,
    private readonly fallback: TtsProvider,
    private readonly fallbackVoice: string,
  ) {}

  async synthesize(request: SynthesizeSpeechRequest): Promise<SynthesizeSpeechResult> {
    try {
      return await this.primary.synthesize(request);
    } catch (primaryErr) {
      try {
        return await this.fallback.synthesize({ ...request, voice: this.fallbackVoice });
      } catch (fallbackErr) {
        throw new Error(
          `Both TTS providers failed. Primary: ${(primaryErr as Error).message}. Fallback: ${(fallbackErr as Error).message}`,
        );
      }
    }
  }
}

