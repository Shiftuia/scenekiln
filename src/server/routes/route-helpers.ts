import type { Response } from "express";
import { SessionOperationError } from "../../session/session-manager.js";

export function audioMimeType(contentType: string | undefined): "audio/webm" | "audio/ogg" | undefined {
  const mimeType = contentType?.split(";", 1)[0]?.trim().toLowerCase();
  return mimeType === "audio/webm" || mimeType === "audio/ogg" ? mimeType : undefined;
}

export function hasExpectedAudioContainer(buffer: Buffer, mimeType: "audio/webm" | "audio/ogg"): boolean {
  return mimeType === "audio/webm"
    ? buffer.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))
    : buffer.subarray(0, 4).equals(Buffer.from("OggS"));
}

export function sendApiError(res: Response, err: unknown): void {
  const status = err instanceof SessionOperationError ? err.status : 500;
  res.status(status).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
}
