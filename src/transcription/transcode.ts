import { spawn } from "node:child_process";

/**
 * Formats the OpenRouter /audio/transcriptions endpoint accepted for
 * microsoft/mai-transcribe-2 (azure) in live tests on 2026-09-09: wav, mp3
 * and flac worked; webm (browser MediaRecorder output), ogg and m4a were
 * rejected with a bare "Provider returned 400". Azure's own docs list
 * WAV/MP3/FLAC only, so this is the model, not a transient outage.
 */
export const MAI_ACCEPTED_FORMATS = new Set(["wav", "mp3", "flac"]);

/** Longest-side budget: OpenRouter returned "The selected model does not support large audio inputs" for a 20 MB (10.5 min 16 kHz) WAV; a 5 MB MP3 of the same audio went through. */
export const MP3_BITRATE_KBPS = 64;

/**
 * Transcodes any ffmpeg-readable audio to mono 16 kHz MP3 in memory, which
 * keeps a 10-minute chunk under ~5 MB (well inside the provider's input
 * limit) and is a format the model accepts. Speech intelligibility at 64 kbps
 * mono is unaffected for ASR purposes — the transcript of the same clip sent
 * as wav vs mp3 matched word for word in the live test.
 *
 * ffmpeg is already a runtime dependency of this container (image resizer,
 * see Dockerfile), so no new install is needed.
 */
export const TRANSCODE_TIMEOUT_MS = 60_000;

export async function transcodeToMp3(audioPath: string, options?: { timeoutMs?: number }): Promise<Buffer> {
  const timeoutMs = options?.timeoutMs ?? TRANSCODE_TIMEOUT_MS;
  const args = [
    "-hide_banner", "-loglevel", "error",
    "-i", audioPath,
    "-vn",
    "-ac", "1",
    "-ar", "16000",
    "-c:a", "libmp3lame",
    "-b:a", `${MP3_BITRATE_KBPS}k`,
    "-f", "mp3",
    "pipe:1",
  ];
  const stdout = await new Promise<Buffer>((resolve, reject) => {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    const child = spawn("ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"], signal: controller.signal });
    const out: Buffer[] = [];
    const errText: Buffer[] = [];
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => errText.push(d));
    child.on("error", (err) => {
      clearTimeout(timer);
      if (timedOut || err.name === "AbortError") {
        reject(new Error(`ffmpeg timed out after ${timeoutMs}ms`));
      } else {
        reject(new Error(`ffmpeg is required to transcode audio for transcription: ${err.message}`));
      }
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`ffmpeg timed out after ${timeoutMs}ms`));
      } else if (code === 0) {
        resolve(Buffer.concat(out));
      } else {
        reject(new Error(`ffmpeg exited with code ${code}: ${Buffer.concat(errText).toString("utf-8").trim()}`.slice(0, 500)));
      }
    });
  });
  if (stdout.length === 0) throw new Error("ffmpeg produced empty audio");
  return stdout;
}
