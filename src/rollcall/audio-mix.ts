import { spawn } from "node:child_process";
import { writeFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/** One recorded voice sample to prepend, in the order it should play. A short silence gap is inserted between samples (and before the real chunk) so the ASR model sees clean speaker boundaries instead of two voices bleeding together. */
export interface RollcallSample {
  characterId: string;
  /** Local filesystem path to the sample's audio bytes (already pulled through the object store read-through helper by the caller — this module never touches ObjectStore directly, same separation as transcode.ts). */
  audioPath: string;
}

const GAP_SECONDS = 0.6;

/**
 * Concatenates every rollcall sample (each speaker's own self-intro) ahead
 * of the real chunk's audio, with a short silence gap between each clip, and
 * transcodes the whole thing to mono 16 kHz MP3 — the same target format
 * transcode.ts already produces, so the transcription provider sees one
 * ordinary file with no idea a rollcall was spliced onto its front. Returns
 * both the mixed audio and the exact prefix duration (seconds) the caller
 * needs to hand to trimPrefixSegments() afterwards so the samples' own
 * segments can be cut back out by timecode.
 *
 * ffmpeg's concat demuxer (a text file listing each input) is used rather
 * than the filter_complex concat filter — simpler to reason about with a
 * variable number of clips of heterogeneous source formats/sample rates,
 * and the format-normalizing decode happens once per clip on ffmpeg's own
 * demuxer/decoder path either way.
 */
export async function mixRollcallPrefix(
  samples: RollcallSample[],
  chunkAudioPath: string,
): Promise<{ mixedAudioPath: string; prefixDurationSeconds: number; cleanup: () => Promise<void> }> {
  if (samples.length === 0) {
    throw new Error("mixRollcallPrefix requires at least one rollcall sample");
  }
  for (const s of samples) {
    if (/[\r\n]/.test(s.audioPath)) throw new Error("Invalid path for concat list: contains newline characters");
  }
  if (/[\r\n]/.test(chunkAudioPath)) throw new Error("Invalid path for concat list: contains newline characters");
  const workDir = await mkdtemp(path.join(tmpdir(), "rollcall-mix-"));
  const cleanup = async () => { await rm(workDir, { recursive: true, force: true }); };

  try {
    const durations = await Promise.all(samples.map((s) => probeDuration(s.audioPath)));
    const prefixDurationSeconds = durations.reduce((sum, d) => sum + d, 0) + GAP_SECONDS * samples.length;

    const silencePath = path.join(workDir, "silence.mp3");
    await generateSilence(silencePath, GAP_SECONDS);

    const listPath = path.join(workDir, "concat-list.txt");
    const lines: string[] = [];
    for (const sample of samples) {
      lines.push(`file '${escapeForConcatList(sample.audioPath)}'`);
      lines.push(`file '${escapeForConcatList(silencePath)}'`);
    }
    lines.push(`file '${escapeForConcatList(chunkAudioPath)}'`);
    await writeFile(listPath, lines.join("\n"), "utf-8");

    const mixedAudioPath = path.join(workDir, "mixed.mp3");
    await runFfmpeg([
      "-hide_banner", "-loglevel", "error",
      "-protocol_whitelist", "file,crypto",
      "-f", "concat", "-safe", "0", "-i", listPath,
      "-vn", "-ac", "1", "-ar", "16000",
      "-c:a", "libmp3lame", "-b:a", "64k",
      mixedAudioPath,
    ]);

    return { mixedAudioPath, prefixDurationSeconds, cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

export interface VerificationSlotTiming {
  characterId: string;
  startTime: number;
  endTime: number;
  durationSeconds: number;
}

/**
 * Concatenates all rollcall samples with silence gaps for post-rollcall STT
 * verification (card §5a), calculating the time range of each slot so validateRollcall()
 * can associate STT segments with specific character slots.
 */
export async function mixRollcallSamplesForVerification(
  samples: RollcallSample[],
): Promise<{ mixedAudioPath: string; slots: VerificationSlotTiming[]; cleanup: () => Promise<void> }> {
  if (samples.length === 0) {
    throw new Error("mixRollcallSamplesForVerification requires at least one rollcall sample");
  }
  for (const s of samples) {
    if (/[\r\n]/.test(s.audioPath)) throw new Error("Invalid path for concat list: contains newline characters");
  }
  const workDir = await mkdtemp(path.join(tmpdir(), "rollcall-verify-"));
  const cleanup = async () => { await rm(workDir, { recursive: true, force: true }); };

  try {
    const durations = await Promise.all(samples.map((s) => probeDuration(s.audioPath)));
    const silencePath = path.join(workDir, "silence.mp3");
    await generateSilence(silencePath, GAP_SECONDS);

    const listPath = path.join(workDir, "concat-list.txt");
    const lines: string[] = [];
    const slots: VerificationSlotTiming[] = [];
    let currentTime = 0;

    for (let i = 0; i < samples.length; i++) {
      const sample = samples[i]!;
      const duration = durations[i]!;
      slots.push({
        characterId: sample.characterId,
        startTime: currentTime,
        endTime: currentTime + duration,
        durationSeconds: duration,
      });
      currentTime += duration;

      lines.push(`file '${escapeForConcatList(sample.audioPath)}'`);
      if (i < samples.length - 1) {
        lines.push(`file '${escapeForConcatList(silencePath)}'`);
        currentTime += GAP_SECONDS;
      }
    }
    await writeFile(listPath, lines.join("\n"), "utf-8");

    const mixedAudioPath = path.join(workDir, "mixed.mp3");
    await runFfmpeg([
      "-hide_banner", "-loglevel", "error",
      "-protocol_whitelist", "file,crypto",
      "-f", "concat", "-safe", "0", "-i", listPath,
      "-vn", "-ac", "1", "-ar", "16000",
      "-c:a", "libmp3lame", "-b:a", "64k",
      mixedAudioPath,
    ]);

    return { mixedAudioPath, slots, cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

export const ROLLCALL_SUBPROCESS_TIMEOUT_MS = 60_000;

export function escapeForConcatList(p: string): string {
  if (/[\r\n]/.test(p)) {
    throw new Error("Invalid path for concat list: contains newline characters");
  }
  return p.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

async function generateSilence(outPath: string, seconds: number): Promise<void> {
  await runFfmpeg([
    "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", `anullsrc=r=16000:cl=mono`,
    "-t", String(seconds),
    "-c:a", "libmp3lame", "-b:a", "64k",
    outPath,
  ]);
}

async function probeDuration(audioPath: string): Promise<number> {
  const args = ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", audioPath];
  const out = await new Promise<string>((resolve, reject) => {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, ROLLCALL_SUBPROCESS_TIMEOUT_MS);

    const child = spawn("ffprobe", args, { stdio: ["ignore", "pipe", "ignore"], signal: controller.signal });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (d: Buffer) => chunks.push(d));
    child.on("error", (err) => {
      clearTimeout(timer);
      if (timedOut || err.name === "AbortError") {
        reject(new Error(`ffprobe timed out after ${ROLLCALL_SUBPROCESS_TIMEOUT_MS}ms`));
      } else {
        reject(err);
      }
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`ffprobe timed out after ${ROLLCALL_SUBPROCESS_TIMEOUT_MS}ms`));
      } else if (code === 0) {
        resolve(Buffer.concat(chunks).toString("utf-8").trim());
      } else {
        reject(new Error(`ffprobe exited ${code}`));
      }
    });
  });
  const seconds = Number(out);
  if (!Number.isFinite(seconds) || seconds < 0) throw new Error(`ffprobe returned an unusable duration for ${audioPath}: "${out}"`);
  return seconds;
}

async function runFfmpeg(args: string[]): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, ROLLCALL_SUBPROCESS_TIMEOUT_MS);

    const child = spawn("ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"], signal: controller.signal });
    const errText: Buffer[] = [];
    child.stderr.on("data", (d: Buffer) => errText.push(d));
    child.on("error", (err) => {
      clearTimeout(timer);
      if (timedOut || err.name === "AbortError") {
        reject(new Error(`ffmpeg timed out after ${ROLLCALL_SUBPROCESS_TIMEOUT_MS}ms`));
      } else {
        reject(new Error(`ffmpeg is required to mix rollcall audio: ${err.message}`));
      }
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`ffmpeg timed out after ${ROLLCALL_SUBPROCESS_TIMEOUT_MS}ms`));
      } else if (code === 0) {
        resolve();
      } else {
        reject(new Error(`ffmpeg exited with code ${code}: ${Buffer.concat(errText).toString("utf-8").trim()}`.slice(0, 500)));
      }
    });
  });
}
