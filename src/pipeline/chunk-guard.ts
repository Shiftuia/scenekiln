import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import type { TranscriptSegment } from "../transcription/provider.js";

/** Chunks shorter than this (settings.minChunkSeconds) are skipped before transcription. */
export const DEFAULT_MIN_CHUNK_SECONDS = 8;
export const MIN_CHUNK_SECONDS_RANGE = { min: 1, max: 120 } as const;

/**
 * Below this many bytes per second of audio the chunk is digital silence
 * (muted mic / no track): browser MediaRecorder opus for room audio with
 * speech runs ~16 kB/s in real sessions, opus of an all-zero signal ~0.5
 * kB/s. Room noise from a live mic encodes at close to full bitrate, so this
 * only catches genuinely empty recordings; the post-transcription check
 * handles "mic on, nobody talking".
 */
export const SILENT_BYTES_PER_SECOND = 2000;

/** A transcript with fewer spoken characters than this is treated as silence — nothing for the analyst to work with. */
export const MIN_TRANSCRIPT_CHARS = 15;

/** The `reason` shown on a skipped chunk (chunk pill tooltip / inspector). */
export const SKIP_REASON = "skipped: silent/too short";

export type ChunkGuardVerdict =
  | { skip: false; durationSeconds?: number; bytes: number }
  | { skip: true; reason: string; detail: string; durationSeconds?: number; bytes: number };

export type DurationProbe = (audioPath: string) => Promise<number | undefined>;

/**
 * Container duration via ffprobe (already a runtime dependency: image
 * resizer + mp3 transcode). Resolves undefined when ffprobe is missing or
 * the file is unreadable so the guard degrades to the byte heuristic
 * instead of failing the chunk.
 */
export const PROBE_AUDIO_TIMEOUT_MS = 15_000;

export async function probeAudioDuration(audioPath: string, options?: { timeoutMs?: number }): Promise<number | undefined> {
  const timeoutMs = options?.timeoutMs ?? PROBE_AUDIO_TIMEOUT_MS;
  const args = ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", audioPath];
  try {
    const out = await new Promise<string>((resolve, reject) => {
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);

      const child = spawn("ffprobe", args, { stdio: ["ignore", "pipe", "ignore"], signal: controller.signal });
      const chunks: Buffer[] = [];
      child.stdout.on("data", (d: Buffer) => chunks.push(d));
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (timedOut) reject(new Error(`ffprobe timed out after ${timeoutMs}ms`));
        else if (code === 0) resolve(Buffer.concat(chunks).toString("utf-8").trim());
        else reject(new Error(`ffprobe exited ${code}`));
      });
    });
    const seconds = Number(out);
    return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Pre-transcription guard. Runs before any transcode/API call so an empty
 * chunk costs nothing. Skips when the audio is shorter than
 * `minChunkSeconds` or when its byte rate says it is digital silence. If the
 * duration can't be probed, only a tiny absolute file size is treated as
 * silence (a chunk under minChunkSeconds of real speech is ~a few kB).
 * `minChunkSeconds: 0` disables the pre-transcription guard entirely.
 */
export async function evaluateAudioChunk(
  audioPath: string,
  opts: { minChunkSeconds?: number; probe?: DurationProbe } = {},
): Promise<ChunkGuardVerdict> {
  const minSeconds = opts.minChunkSeconds ?? DEFAULT_MIN_CHUNK_SECONDS;
  if (minSeconds <= 0) return { skip: false, bytes: 0 };
  const probe = opts.probe ?? probeAudioDuration;

  // A missing/unreadable file is not "silence" — let the transcription
  // provider raise its own error for it, as it always did.
  const bytes = await stat(audioPath).then((s) => s.size).catch(() => undefined);
  if (bytes === undefined) return { skip: false, bytes: 0 };
  if (bytes === 0) {
    return { skip: true, reason: SKIP_REASON, detail: "audio file is empty", bytes };
  }

  const durationSeconds = await probe(audioPath);
  if (durationSeconds === undefined) {
    if (bytes < SILENT_BYTES_PER_SECOND * minSeconds) {
      return { skip: true, reason: SKIP_REASON, detail: `duration unknown, only ${bytes} bytes`, bytes };
    }
    return { skip: false, bytes };
  }

  if (durationSeconds < minSeconds) {
    return { skip: true, reason: SKIP_REASON, detail: `${durationSeconds.toFixed(1)} s < ${minSeconds} s minimum`, durationSeconds, bytes };
  }
  const bytesPerSecond = bytes / durationSeconds;
  if (bytesPerSecond < SILENT_BYTES_PER_SECOND) {
    return {
      skip: true,
      reason: SKIP_REASON,
      detail: `${Math.round(bytesPerSecond)} B/s over ${durationSeconds.toFixed(1)} s looks like digital silence`,
      durationSeconds,
      bytes,
    };
  }
  return { skip: false, durationSeconds, bytes };
}

/**
 * Post-transcription guard: true when the model heard nothing worth
 * analysing. Counts spoken characters only — for diarized output that is the
 * segments' text (the formatted `[mm:ss] Speaker N:` prefixes would
 * otherwise pad an empty transcript past the threshold); plain providers
 * are judged on the text itself.
 */
export function isTranscriptSilent(text: string, segments?: TranscriptSegment[]): boolean {
  const spoken = segments?.length ? segments.map((s) => s.text).join(" ") : text;
  return spoken.replace(/\s+/g, " ").trim().length < MIN_TRANSCRIPT_CHARS;
}
