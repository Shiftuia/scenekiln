import { readFile } from "node:fs/promises";
import { DEFAULT_CAMPAIGN_LANGUAGE } from "../types.js";
import { openRouterClient } from "../openrouter/client.js";
import type { TranscribeRequest, TranscribeResult, TranscriptSegment, TranscriptionProvider } from "./provider.js";
import { formatDiarizedTranscript } from "./format.js";
import { MAI_ACCEPTED_FORMATS, transcodeToMp3 } from "./transcode.js";
import { ProviderCostError } from "../costs/provider-cost-error.js";
import { reportedUsdCost } from "../costs/money.js";

export const MAI_TRANSCRIBE_MODEL = "microsoft/mai-transcribe-2";

interface VerboseSegment {
  id?: number;
  start?: number;
  end?: number;
  text?: string;
  speaker?: number;
}

interface VerboseTranscriptionResponse {
  text?: string;
  language?: string;
  duration?: number;
  segments?: VerboseSegment[];
  usage?: { seconds?: number; cost?: number };
}

export interface DiarizedProviderOptions {
  /** Injected for tests; defaults to the shared OpenRouter client. */
  client?: Pick<typeof openRouterClient, "transcribeAudio">;
  /** Injected for tests; defaults to the ffmpeg transcoder. */
  transcode?: (audioPath: string) => Promise<Buffer>;
  /** Diagnostic sink (segment count, speakers, cost). */
  log?: (message: string) => void;
}

/**
 * Speaker-diarized transcription through OpenRouter's /audio/transcriptions
 * endpoint with microsoft/mai-transcribe-2 (served by the "azure" provider).
 *
 * Verified live on 2026-09-09 (see docs/stt-diarization.md for the full
 * findings):
 * - diarization is OFF unless `provider.options.azure.diarization.enabled`
 *   is set; with it, every segment carries a `speaker` index;
 * - speaker indices restart at 0 on every request — they are NOT stable
 *   across chunks of the same session, so this provider only emits generic
 *   "Speaker N" labels and never tries to persist an index->person map;
 * - webm/ogg/m4a input is rejected (400); wav/mp3/flac accepted, and a
 *   20 MB wav is rejected as "large audio input" — hence the mp3 transcode;
 * - `azure.phraseList.phrases` (keyword biasing) is accepted without error
 *   but showed no effect on this model in tests; Microsoft's docs say phrase
 *   lists apply to mai-transcribe-1.5 only, so it is not sent.
 */
export class OpenRouterDiarizedTranscriptionProvider implements TranscriptionProvider {
  private readonly client: Pick<typeof openRouterClient, "transcribeAudio">;
  private readonly transcode: (audioPath: string) => Promise<Buffer>;
  private readonly log?: (message: string) => void;

  constructor(
    private readonly apiKey: string,
    private readonly getModel: () => string,
    options: DiarizedProviderOptions = {},
  ) {
    this.client = options.client ?? openRouterClient;
    this.transcode = options.transcode ?? transcodeToMp3;
    this.log = options.log;
  }

  async transcribe(request: TranscribeRequest): Promise<TranscribeResult> {
    let format = request.format.toLowerCase();
    let data: string;
    if (MAI_ACCEPTED_FORMATS.has(format)) {
      data = await readFile(request.audioPath, { encoding: "base64" });
    } else {
      // Browser MediaRecorder chunks are webm/opus, which the model rejects.
      data = (await this.transcode(request.audioPath)).toString("base64");
      format = "mp3";
    }

    const body = {
      model: this.getModel(),
      input_audio: { data, format },
      language: request.language ?? DEFAULT_CAMPAIGN_LANGUAGE,
      response_format: "verbose_json",
      timestamp_granularities: ["segment"],
      provider: { options: { azure: { diarization: { enabled: true } } } },
    };

    const json = (await this.client.transcribeAudio(this.apiKey, body)) as VerboseTranscriptionResponse;
    const costUsd = reportedUsdCost(json.usage?.cost);

    const segments: TranscriptSegment[] = (json.segments ?? [])
      .filter((s) => (s.text ?? "").trim().length > 0)
      .map((s) => ({
        start: s.start ?? 0,
        end: s.end ?? s.start ?? 0,
        text: (s.text ?? "").trim(),
        speaker: s.speaker,
      }));

    const text = formatDiarizedTranscript(segments) ?? json.text?.trim();
    if (!text) {
      throw new ProviderCostError("Transcription returned empty text", this.getModel(), costUsd);
    }

    if (this.log) {
      const speakers = new Set(segments.map((s) => s.speaker).filter((s): s is number => s !== undefined));
      const cost = costUsd !== null ? `, $${costUsd.toFixed(6)}` : "";
      this.log(`Transcribed ${json.duration?.toFixed(0) ?? "?"}s: ${segments.length} segments, ${speakers.size} speaker(s)${cost}`);
    }

    return {
      text,
      segments: segments.length ? segments : undefined,
      model: this.getModel(),
      costUsd,
    };
  }
}
