import { useRef, useState } from "react";
import { Button, Modal } from "../../ui/index.js";
import { methodJson } from "../../../lib/api.js";
import type { Campaign, CampaignCharacter } from "../../../lib/types.js";

interface CampaignPhotoCropDialogProps {
  open: boolean;
  onClose: () => void;
  campaignId: string;
  character: CampaignCharacter;
  campaignPhotoUrl: string;
  onCropped: (campaign: Campaign) => void;
}

interface DragRect {
  /** All fields are fractions (0..1) of the displayed image's own box — same coordinate system the server crop endpoint expects. */
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Lets the user drag a rectangle over the campaign photo to pick out one
 * person; the rectangle (as fractions of the image) is sent to the server,
 * which does the actual pixel crop (see cropForReference in resize.ts) —
 * the client never touches pixels itself.
 */
export function CampaignPhotoCropDialog({ open, onClose, campaignId, character, campaignPhotoUrl, onCropped }: CampaignPhotoCropDialogProps) {
  const imgRef = useRef<HTMLImageElement>(null);
  const [rect, setRect] = useState<DragRect | null>(null);
  const dragStart = useRef<{ x: number; y: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  function fractionsFromEvent(e: React.PointerEvent<HTMLDivElement>): { x: number; y: number } {
    const box = imgRef.current!.getBoundingClientRect();
    return {
      x: Math.min(1, Math.max(0, (e.clientX - box.left) / box.width)),
      y: Math.min(1, Math.max(0, (e.clientY - box.top) / box.height)),
    };
  }

  function handlePointerDown(e: React.PointerEvent<HTMLDivElement>) {
    dragStart.current = fractionsFromEvent(e);
    setRect(null);
    setError(null);
  }

  function handlePointerMove(e: React.PointerEvent<HTMLDivElement>) {
    if (!dragStart.current) return;
    const cur = fractionsFromEvent(e);
    const start = dragStart.current;
    setRect({
      x: Math.min(start.x, cur.x),
      y: Math.min(start.y, cur.y),
      width: Math.abs(cur.x - start.x),
      height: Math.abs(cur.y - start.y),
    });
  }

  function handlePointerUp() {
    dragStart.current = null;
  }

  function handleClose() {
    setRect(null);
    setError(null);
    onClose();
  }

  async function handleConfirm() {
    if (!rect || rect.width <= 0 || rect.height <= 0) {
      setError("Drag a rectangle around the person first.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const updated = await methodJson(
        "POST",
        `/api/campaigns/${campaignId}/characters/${character.id}/reference/from-campaign-photo`,
        rect,
      );
      setRect(null);
      onCropped(updated);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal open={open} onClose={handleClose} title={`Take ${character.name}'s reference from the campaign photo`}>
      <p className="mb-2 text-sm text-text-muted">Drag a rectangle around {character.name} in the photo.</p>
      <div
        className="relative select-none"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
      >
        <img ref={imgRef} src={campaignPhotoUrl} alt="Campaign photo" className="w-full rounded-md border border-surface-5" draggable={false} />
        {rect && (
          <div
            className="absolute border-2 border-accent bg-accent/20"
            style={{
              left: `${rect.x * 100}%`,
              top: `${rect.y * 100}%`,
              width: `${rect.width * 100}%`,
              height: `${rect.height * 100}%`,
            }}
          />
        )}
      </div>
      {error && <p role="alert" className="mt-2 text-sm text-state-error">{error}</p>}
      <div className="mt-4 flex items-center justify-end gap-2">
        <Button variant="ghost" onClick={handleClose} disabled={saving}>Cancel</Button>
        <Button variant="primary" onClick={() => void handleConfirm()} disabled={saving || !rect}>
          {saving ? "Saving…" : "Save as reference"}
        </Button>
      </div>
    </Modal>
  );
}
