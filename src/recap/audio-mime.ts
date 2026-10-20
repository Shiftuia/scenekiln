const MIME_TO_EXT: Record<string, string> = {
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/wav": "wav",
  "audio/wave": "wav",
  "audio/x-wav": "wav",
  "audio/ogg": "ogg",
  "audio/pcm": "pcm",
};

export function extensionForAudioMimeType(mimeType: string): string {
  return MIME_TO_EXT[mimeType.toLowerCase()] ?? "mp3";
}
