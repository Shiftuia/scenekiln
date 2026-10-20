import { spawn } from "node:child_process";

/** Longest side of the reference derivative sent to the image model. The full-size upload can be several MB of base64 per request for no fidelity gain. */
export const REFERENCE_MAX_SIDE = 1024;
const JPEG_QUALITY = 85;

export interface ResizeResult {
  buffer: Buffer;
  mimeType: "image/jpeg";
  /** Which backend produced it — surfaced in logs so a missing dependency is visible. */
  backend: "sharp" | "ffmpeg";
}

/**
 * Produces a JPEG whose longest side is at most REFERENCE_MAX_SIDE px.
 *
 * Backend order: `sharp` if it is installed (optional dependency — it ships
 * prebuilt binaries for node:20-slim/debian), else `ffmpeg` on PATH, else
 * throws. Callers treat a throw as "no derivative": the original upload is
 * sent instead, so a missing resizer degrades bandwidth, never correctness.
 */
export async function resizeForReference(input: Buffer, mimeType: string): Promise<ResizeResult> {
  const viaSharp = await resizeWithSharp(input);
  if (viaSharp) return viaSharp;
  return resizeWithFfmpeg(input, mimeType);
}

async function resizeWithSharp(input: Buffer): Promise<ResizeResult | undefined> {
  const sharp = await loadSharp();
  if (!sharp) return undefined;
  const buffer = await sharp(input)
    .rotate()
    .resize({ width: REFERENCE_MAX_SIDE, height: REFERENCE_MAX_SIDE, fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: JPEG_QUALITY })
    .toBuffer();
  return { buffer, mimeType: "image/jpeg", backend: "sharp" };
}

interface SharpLike {
  rotate(): SharpLike;
  resize(opts: { width?: number; height?: number; fit: "inside"; withoutEnlargement: boolean }): SharpLike;
  extract(opts: { left: number; top: number; width: number; height: number }): SharpLike;
  jpeg(opts: { quality: number }): SharpLike;
  toBuffer(): Promise<Buffer>;
  metadata(): Promise<{ width?: number; height?: number }>;
}

async function loadSharp(): Promise<((input: Buffer) => SharpLike) | undefined> {
  try {
    // Optional dependency: resolved at runtime so the app starts without it.
    const mod = (await import("sharp" as string)) as { default?: (input: Buffer) => SharpLike };
    return mod.default;
  } catch {
    return undefined;
  }
}

/**
 * Best-effort pixel dimensions for the images passport (migration 0035's
 * width/height columns). `sharp` is already an optional runtime dependency
 * here (see loadSharp above) — when it isn't installed this returns
 * undefined rather than adding a mandatory image-parsing dependency just
 * for two nullable metadata columns.
 */
export async function getImageDimensions(input: Buffer): Promise<{ width: number; height: number } | undefined> {
  const sharp = await loadSharp();
  if (!sharp) return undefined;
  try {
    const metadata = await sharp(input).metadata();
    return metadata.width && metadata.height ? { width: metadata.width, height: metadata.height } : undefined;
  } catch {
    return undefined;
  }
}

async function resizeWithFfmpeg(input: Buffer, mimeType: string): Promise<ResizeResult> {
  return runFfmpeg(input, mimeType, `scale=w='min(iw,${REFERENCE_MAX_SIDE})':h='min(ih,${REFERENCE_MAX_SIDE})':force_original_aspect_ratio=decrease`);
}

/** Crop rectangle as fractions (0..1) of the source image's own width/height. */
export interface CropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Below this many source pixels on the shorter side, a crop is too small to keep a face recognisable. */
export const MIN_CROP_SIDE_PX = 80;

/**
 * Crops `input` to `rect` (fractions of its own dimensions) and returns a
 * resized-for-reference JPEG. Uses `sharp` when installed, else falls back
 * to `ffprobe` (for dimensions) + `ffmpeg`'s crop filter — this project only
 * ships ffmpeg in production (see Dockerfile), so the ffmpeg path is not
 * optional here the way it is for resizeForReference's fallback ordering.
 */
export async function cropForReference(input: Buffer, rect: CropRect, mimeType: string): Promise<ResizeResult> {
  if (rect.x < 0 || rect.y < 0 || rect.width <= 0 || rect.height <= 0 || rect.x + rect.width > 1 || rect.y + rect.height > 1) {
    throw new Error("Crop rectangle is out of bounds");
  }
  const sharp = await loadSharp();
  if (sharp) return cropWithSharp(sharp, input, rect);
  return cropWithFfmpeg(input, rect, mimeType);
}

async function cropWithSharp(sharp: (input: Buffer) => SharpLike, input: Buffer, rect: CropRect): Promise<ResizeResult> {
  const meta = await sharp(input).metadata();
  const sourceWidth = meta.width;
  const sourceHeight = meta.height;
  if (!sourceWidth || !sourceHeight) throw new Error("Could not read the source image's dimensions");
  const { left, top, width, height } = pixelRect(rect, sourceWidth, sourceHeight);
  const buffer = await sharp(input)
    .extract({ left, top, width, height })
    .resize({ width: REFERENCE_MAX_SIDE, height: REFERENCE_MAX_SIDE, fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: JPEG_QUALITY })
    .toBuffer();
  return { buffer, mimeType: "image/jpeg", backend: "sharp" };
}

async function cropWithFfmpeg(input: Buffer, rect: CropRect, mimeType: string): Promise<ResizeResult> {
  const { width: sourceWidth, height: sourceHeight } = await probeDimensions(input);
  const { left, top, width, height } = pixelRect(rect, sourceWidth, sourceHeight);
  const filter = `crop=${width}:${height}:${left}:${top},scale=w='min(iw,${REFERENCE_MAX_SIDE})':h='min(ih,${REFERENCE_MAX_SIDE})':force_original_aspect_ratio=decrease`;
  const result = await runFfmpeg(input, mimeType, filter);
  return { ...result, backend: "ffmpeg" };
}

/** Converts a fractional CropRect to source-pixel bounds, enforcing the minimum recognisable size. */
function pixelRect(rect: CropRect, sourceWidth: number, sourceHeight: number): { left: number; top: number; width: number; height: number } {
  const left = Math.round(rect.x * sourceWidth);
  const top = Math.round(rect.y * sourceHeight);
  const width = Math.min(sourceWidth - left, Math.round(rect.width * sourceWidth));
  const height = Math.min(sourceHeight - top, Math.round(rect.height * sourceHeight));
  if (Math.min(width, height) < MIN_CROP_SIDE_PX) {
    throw new Error(`Crop is too small to keep the person recognisable (minimum ${MIN_CROP_SIDE_PX}px)`);
  }
  return { left, top, width, height };
}

export const RESIZE_SUBPROCESS_TIMEOUT_MS = 30_000;

/** Reads pixel dimensions via ffprobe — used only on the ffmpeg crop path, where sharp isn't available to read metadata. */
async function probeDimensions(input: Buffer): Promise<{ width: number; height: number }> {
  const args = ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=s=x:p=0", "-"];
  const stdout = await new Promise<string>((resolve, reject) => {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, RESIZE_SUBPROCESS_TIMEOUT_MS);

    const child = spawn("ffprobe", args, { stdio: ["pipe", "pipe", "pipe"], signal: controller.signal });
    const out: Buffer[] = [];
    const errText: Buffer[] = [];
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => errText.push(d));
    child.on("error", (err) => {
      clearTimeout(timer);
      if (timedOut || err.name === "AbortError") {
        reject(new Error(`ffprobe timed out after ${RESIZE_SUBPROCESS_TIMEOUT_MS}ms`));
      } else {
        reject(new Error(`No image resizer available (install 'sharp' or ffmpeg): ${err.message}`));
      }
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`ffprobe timed out after ${RESIZE_SUBPROCESS_TIMEOUT_MS}ms`));
      } else if (code === 0) {
        resolve(Buffer.concat(out).toString("utf-8").trim());
      } else {
        reject(new Error(`ffprobe exited with code ${code}: ${Buffer.concat(errText).toString("utf-8").trim()}`));
      }
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(input);
  });
  const [width, height] = stdout.split("x").map(Number);
  if (!width || !height) throw new Error("Could not read the source image's dimensions");
  return { width, height };
}

async function runFfmpeg(input: Buffer, mimeType: string, videoFilter: string): Promise<ResizeResult> {
  // -q:v 2..31 for mjpeg; ~4 corresponds to roughly JPEG quality 85.
  const args = [
    "-hide_banner", "-loglevel", "error",
    "-f", mimeType === "image/webp" ? "webp_pipe" : mimeType === "image/jpeg" ? "jpeg_pipe" : "png_pipe",
    "-i", "pipe:0",
    "-vf", videoFilter,
    "-frames:v", "1",
    "-q:v", "4",
    "-f", "image2pipe", "-vcodec", "mjpeg",
    "pipe:1",
  ];
  const stdout = await new Promise<Buffer>((resolve, reject) => {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, RESIZE_SUBPROCESS_TIMEOUT_MS);

    const child = spawn("ffmpeg", args, { stdio: ["pipe", "pipe", "pipe"], signal: controller.signal });
    const out: Buffer[] = [];
    const errText: Buffer[] = [];
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => errText.push(d));
    child.on("error", (err) => {
      clearTimeout(timer);
      if (timedOut || err.name === "AbortError") {
        reject(new Error(`ffmpeg timed out after ${RESIZE_SUBPROCESS_TIMEOUT_MS}ms`));
      } else {
        reject(new Error(`No image resizer available (install 'sharp' or ffmpeg): ${err.message}`));
      }
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`ffmpeg timed out after ${RESIZE_SUBPROCESS_TIMEOUT_MS}ms`));
      } else if (code === 0) {
        resolve(Buffer.concat(out));
      } else {
        reject(new Error(`ffmpeg exited with code ${code}: ${Buffer.concat(errText).toString("utf-8").trim()}`));
      }
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(input);
  });
  if (stdout.length === 0) throw new Error("ffmpeg produced an empty reference image");
  return { buffer: stdout, mimeType: "image/jpeg", backend: "ffmpeg" };
}
