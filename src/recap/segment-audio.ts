import path from "node:path";
import type { RecapSegment } from "../types.js";
import type { TtsProvider } from "../tts/provider.js";
import type { ObjectStore } from "../storage/object-store.js";
import type { DurationProbe } from "../pipeline/chunk-guard.js";
import { extensionForAudioMimeType } from "./audio-mime.js";
import { estimateDurationMsFromChars } from "./timing.js";

/** Card 2: 2 retries (3 attempts total) at 5s/20s before a segment's audio is given up on. */
export const SEGMENT_RETRY_DELAYS_MS = [5_000, 20_000];
/** Card 2: max concurrent per-segment TTS calls. */
export const SEGMENT_CONCURRENCY = 3;

export interface SegmentSynthesisConfig {
  tts: TtsProvider;
  objectStore: ObjectStore;
  campaignsDir: string;
  probeAudioDuration: DurationProbe;
  voice: string;
  instructions?: string;
  responseFormat?: string;
  language: string;
  /** Card 2: silent-frame fallback length (ms) when a segment never synthesizes. */
  secondsPerImage: number;
  campaignId: string;
  sessionId: string;
  concurrency?: number;
  retryDelaysMs?: number[];
  /** Test seam — replaces the real timer between retries. */
  sleep?: (ms: number) => Promise<void>;
}

/** One narration segment once per-segment TTS has run — always has a duration (real or fallback), never blocks the rest of the recap. */
export interface SynthesizedSegment extends RecapSegment {
  audioKey?: string;
  durationMs: number;
  model?: string;
  costUsd?: number;
  mimeType?: string;
  /** True when every retry failed and this segment is showing its image silently instead of narrated audio. */
  failed: boolean;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Card 2: one TTS call per image, capped concurrency, retry-only-the-failed-segment
 * (never re-synthesizes a segment that already succeeded), with a silent-slide
 * fallback so one stubborn segment never fails the whole recap.
 */
export async function synthesizeSegments(
  segments: Omit<RecapSegment, "startMs" | "durationMs">[],
  config: SegmentSynthesisConfig,
): Promise<SynthesizedSegment[]> {
  const concurrency = config.concurrency ?? SEGMENT_CONCURRENCY;
  const results = new Array<SynthesizedSegment>(segments.length);
  let cursor = 0;
  async function worker(): Promise<void> {
    while (true) {
      const index = cursor++;
      if (index >= segments.length) return;
      results[index] = await synthesizeOneSegment(segments[index], config);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, segments.length) }, worker));
  return results;
}

async function synthesizeOneSegment(
  segment: Omit<RecapSegment, "startMs" | "durationMs">,
  config: SegmentSynthesisConfig,
): Promise<SynthesizedSegment> {
  if (!segment.text.trim()) {
    return { ...segment, durationMs: config.secondsPerImage * 1000, failed: false };
  }

  const delays = config.retryDelaysMs ?? SEGMENT_RETRY_DELAYS_MS;
  const sleep = config.sleep ?? defaultSleep;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      const speech = await config.tts.synthesize({
        text: segment.text,
        voice: config.voice,
        instructions: config.instructions,
        responseFormat: config.responseFormat,
      });
      const ext = extensionForAudioMimeType(speech.mimeType);
      const audioKey = `${config.campaignId}/sessions/${config.sessionId}/recap/segments/${segment.chunkId}.${ext}`;
      await config.objectStore.putObject(audioKey, speech.audioBuffer, speech.mimeType);

      // The object store may not be disk-backed, but recap generation only
      // ever runs with STORAGE_DRIVER=disk today — ffprobe needs a real
      // path, so resolve the key back to one to probe it (matches the
      // whole-recap probe this replaces).
      const audioPath = path.join(config.campaignsDir, audioKey);
      const probedSeconds = await config.probeAudioDuration(audioPath);
      const durationMs = probedSeconds !== undefined
        ? Math.round(probedSeconds * 1000)
        : estimateDurationMsFromChars(segment.text, config.language);

      return { ...segment, audioKey, durationMs, model: speech.model, costUsd: speech.costUsd, mimeType: speech.mimeType, failed: false };
    } catch (err) {
      lastErr = err;
      if (attempt < delays.length) await sleep(delays[attempt]);
    }
  }
  console.error(`[recap] segment ${segment.chunkId} failed all ${delays.length + 1} TTS attempts, falling back to a silent slide:`, lastErr);
  return { ...segment, durationMs: config.secondsPerImage * 1000, failed: true };
}
