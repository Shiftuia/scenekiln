export interface SynthesizeSpeechRequest {
  text: string;
  voice: string;
  /** Passed as provider.options.xai.instructions on OpenRouter; ignored by providers/models that don't support it. */
  instructions?: string;
  responseFormat?: string;
}

export interface SynthesizeSpeechResult {
  audioBuffer: Buffer;
  mimeType: string;
  /** Model id that actually produced this audio (primary or fallback). */
  model: string;
  /** USD cost read back from the provider's own usage/generation reporting, when available. */
  costUsd?: number;
}

export interface TtsProvider {
  synthesize(request: SynthesizeSpeechRequest): Promise<SynthesizeSpeechResult>;
}
