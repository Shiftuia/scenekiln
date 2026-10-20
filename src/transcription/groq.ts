import { readFile } from "node:fs/promises";
import { DEFAULT_CAMPAIGN_LANGUAGE } from "../types.js";
import { groqClient } from "../groq/client.js";
import type { TranscribeRequest, TranscribeResult, TranscriptionProvider } from "./provider.js";

interface TranscriptionResponse {
  text?: string;
}

/**
 * Groq's whisper-large-v3-turbo doesn't do diarization — unlike the
 * OpenRouter path there's no speaker-labeled turn reconstruction here, just
 * the plain transcript text (same fallback shape formatDiarizedTranscript()
 * uses when a provider carries no speaker data).
 */
export class GroqTranscriptionProvider implements TranscriptionProvider {
  constructor(
    private readonly apiKey: string,
    private readonly getModel: () => string,
  ) {}

  async transcribe(request: TranscribeRequest): Promise<TranscribeResult> {
    const buffer = await readFile(request.audioPath);
    const form = new FormData();
    form.append("model", this.getModel());
    form.append("language", request.language ?? DEFAULT_CAMPAIGN_LANGUAGE);
    form.append("response_format", "json");
    form.append("file", new Blob([buffer]), `audio.${request.format}`);

    const json = (await groqClient.transcribeAudio(this.apiKey, form)) as TranscriptionResponse;
    const text = json.text?.trim();
    if (!text) {
      throw new Error("Transcription returned empty text");
    }
    // Groq's transcription endpoint doesn't report a cost — unknown, not free.
    return { text, model: this.getModel(), costUsd: null };
  }
}
