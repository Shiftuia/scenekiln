import { useCallback, useRef, useState, type KeyboardEvent } from "react";
import { Loader2 } from "lucide-react";
import type { Campaign, CampaignCharacter } from "../../../lib/types.js";

const ALLOWED_TYPES = ["image/jpeg", "image/png", "image/webp"];
const MAX_BYTES = 5 * 1024 * 1024;

function validateFile(file: File): string | null {
  if (file.type && !ALLOWED_TYPES.includes(file.type)) {
    return `Unsupported file type (${file.type || "unknown"}). Use JPEG, PNG, or WebP.`;
  }
  if (file.size > MAX_BYTES) {
    return `File is ${(file.size / (1024 * 1024)).toFixed(1)} MB — the limit is 5 MB.`;
  }
  return null;
}

interface ReferenceTileProps {
  campaignId: string;
  character: CampaignCharacter;
  url: string | null;
  caption: string;
  onUploaded: (campaign: Campaign) => void;
}

/**
 * One-step reference upload: click, drag&drop, or paste an image and it
 * uploads immediately (no separate "Upload" button). Shows a local object-URL
 * preview with a spinner overlay while the request is in flight, then swaps
 * to the server's own URL on success or reverts to the previous image on
 * error. Upload status lives on the tile itself, independent of the
 * character's Save-name/description status elsewhere in the form.
 */
export function ReferenceTile({ campaignId, character, url, caption, onUploaded }: ReferenceTileProps) {
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const objectUrlRef = useRef<string | null>(null);

  const upload = useCallback(
    async (file: File) => {
      const validationError = validateFile(file);
      if (validationError) {
        setError(validationError);
        return;
      }
      setError(null);
      if (objectUrlRef.current) URL.revokeObjectURL(objectUrlRef.current);
      const localUrl = URL.createObjectURL(file);
      objectUrlRef.current = localUrl;
      setPreviewUrl(localUrl);
      setUploading(true);
      setSaved(false);
      try {
        const res = await fetch(`/api/campaigns/${campaignId}/characters/${character.id}/reference`, {
          method: "POST",
          headers: { "Content-Type": file.type || "application/octet-stream" },
          body: file,
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || res.statusText);
        onUploaded(body as Campaign);
        setSaved(true);
        setTimeout(() => setSaved(false), 2500);
      } catch (err) {
        setError((err as Error).message);
      } finally {
        setUploading(false);
        setPreviewUrl(null);
        if (objectUrlRef.current) {
          URL.revokeObjectURL(objectUrlRef.current);
          objectUrlRef.current = null;
        }
        if (inputRef.current) inputRef.current.value = "";
      }
    },
    [campaignId, character.id, onUploaded],
  );

  function handleFiles(files: FileList | null) {
    const file = files?.[0];
    if (file) void upload(file);
  }

  function handleKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      inputRef.current?.click();
    }
  }

  const displayUrl = previewUrl ?? url;

  return (
    <div>
      <div
        role="button"
        tabIndex={0}
        aria-label={url ? `Replace reference photo for ${character.name}` : `Upload reference photo for ${character.name}`}
        onClick={() => inputRef.current?.click()}
        onKeyDown={handleKeyDown}
        onPaste={(e) => {
          const item = Array.from(e.clipboardData.items).find((i) => i.type.startsWith("image/"));
          const file = item?.getAsFile();
          if (file) {
            e.preventDefault();
            void upload(file);
          }
        }}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          handleFiles(e.dataTransfer.files);
        }}
        className="group relative aspect-square w-40 cursor-pointer overflow-hidden rounded-lg border border-surface-5 bg-surface-1 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
      >
        <input
          ref={inputRef}
          type="file"
          accept="image/jpeg,image/png,image/webp"
          aria-hidden="true"
          tabIndex={-1}
          className="sr-only"
          onChange={(e) => handleFiles(e.target.files)}
        />
        {displayUrl ? (
          <img src={displayUrl} alt={`Active reference for ${character.name}`} className="h-full w-full object-cover" />
        ) : (
          <div className="flex h-full items-center justify-center p-3 text-center text-xs text-text-faint">
            Drag a photo, paste, or click
          </div>
        )}
        {uploading && (
          <div role="status" className="absolute inset-0 flex items-center justify-center bg-ink-950/50">
            <Loader2 className="h-6 w-6 animate-spin text-white" aria-label="Uploading" />
          </div>
        )}
        {saved && !uploading && (
          <span className="absolute bottom-1 right-1 rounded bg-state-success/90 px-1.5 py-0.5 text-[10px] font-semibold text-white">
            Saved
          </span>
        )}
      </div>
      <p className="mt-1 text-[11px] leading-tight text-text-muted">{caption}</p>
      {error && <p role="alert" className="mt-1 text-xs text-state-error">{error}</p>}
    </div>
  );
}
