import { readFile } from "node:fs/promises";
import { DEFAULT_CAMPAIGN_LANGUAGE } from "../types.js";
import { openRouterClient } from "../openrouter/client.js";
import type { TranscribeRequest, TranscribeResult, TranscriptSegment, TranscriptionProvider } from "./provider.js";
import { formatDiarizedTranscript } from "./format.js";
import { ProviderCostError } from "../costs/provider-cost-error.js";
import { reportedUsdCost } from "../costs/money.js";

/** One word as returned by a diarization-capable ASR model (e.g. x-ai/grok-stt-1.0). */
interface DiarizedWord {
  text?: string;
  word?: string;
  start?: number;
  end?: number;
  speaker?: number;
}

/** Segment-shaped diarization, used by some providers instead of per-word speaker tags. */
interface DiarizedSegment {
  text?: string;
  start?: number;
  end?: number;
  speaker?: number;
}

interface TranscriptionResponse {
  text?: string;
  words?: DiarizedWord[];
  segments?: DiarizedSegment[];
  usage?: { cost?: number };
}

/** Normalizes word- or segment-level speaker data into TranscriptSegments (words grouped into same-speaker runs). */
function toSegments(json: TranscriptionResponse): TranscriptSegment[] | undefined {
  if (json.words?.some((w) => w.speaker !== undefined)) {
    const out: TranscriptSegment[] = [];
    for (const w of json.words) {
      const text = w.text ?? w.word ?? "";
      const speaker = w.speaker ?? 0;
      const last = out[out.length - 1];
      if (last && last.speaker === speaker) {
        last.text += ` ${text}`;
        last.end = w.end ?? last.end;
      } else {
        out.push({ speaker, start: w.start ?? 0, end: w.end ?? w.start ?? 0, text });
      }
    }
    return out;
  }
  if (json.segments?.some((s) => s.speaker !== undefined)) {
    return json.segments.map((s) => ({ speaker: s.speaker ?? 0, start: s.start ?? 0, end: s.end ?? s.start ?? 0, text: s.text ?? "" }));
  }
  return undefined;
}

/**
 * Generic OpenRouter transcription provider (TRANSCRIPTION_PROVIDER=openrouter):
 * best-effort diarization pass-through for models like x-ai/grok-stt-1.0.
 * For microsoft/mai-transcribe-2 use OpenRouterDiarizedTranscriptionProvider
 * (TRANSCRIPTION_PROVIDER=openrouter-diarized), which knows that model's
 * option names and input-format limits.
 */
export class OpenRouterTranscriptionProvider implements TranscriptionProvider {
  constructor(
    private readonly apiKey: string,
    private readonly getModel: () => string,
  ) {}

  async transcribe(request: TranscribeRequest): Promise<TranscribeResult> {
    const data = await readFile(request.audioPath, { encoding: "base64" });

    const body = {
      model: this.getModel(),
      input_audio: { data, format: request.format },
      language: request.language ?? DEFAULT_CAMPAIGN_LANGUAGE,
      response_format: "verbose_json",
      // diarize/speaker output isn't part of OpenRouter's documented generic schema
      // (only the underlying x-ai/grok-stt-1.0 API documents it), so this is a best-effort
      // pass-through. formatDiarizedTranscript() falls back to plain text if it's dropped.
      diarize: true,
    };

    const json = (await openRouterClient.transcribeAudio(this.apiKey, body)) as TranscriptionResponse;
    const costUsd = reportedUsdCost(json.usage?.cost);
    const segments = toSegments(json);
    const text = formatDiarizedTranscript(segments) ?? json.text?.trim();
    if (!text) {
      throw new ProviderCostError("Transcription returned empty text", this.getModel(), costUsd);
    }
    return { text, segments, model: this.getModel(), costUsd };
  }
}
