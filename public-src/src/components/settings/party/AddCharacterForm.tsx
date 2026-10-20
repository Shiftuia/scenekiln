import { useRef, useState } from "react";
import { Button, Input, Section } from "../../ui/index.js";
import { methodJson } from "../../../lib/api.js";
import type { Campaign } from "../../../lib/types.js";

interface AddCharacterFormProps {
  campaignId: string;
  onAdded: (campaign: Campaign) => void;
}

/** Ported from #newCharName/#newCharPlayerName/#newCharDescription/addCharBtn. */
export function AddCharacterForm({ campaignId, onAdded }: AddCharacterFormProps) {
  const [name, setName] = useState("");
  const [playerName, setPlayerName] = useState("");
  const [description, setDescription] = useState("");
  const [photo, setPhoto] = useState<File | null>(null);
  const [status, setStatus] = useState<{ text: string; error: boolean } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  async function submit() {
    if (submitting) return;
    const trimmedName = name.trim();
    const trimmedDescription = description.trim();
    if (!trimmedName || !trimmedDescription) {
      setStatus({ text: "Name and description are required to add a character.", error: true });
      return;
    }
    setSubmitting(true);
    try {
      const created = await methodJson("POST", `/api/campaigns/${campaignId}/characters`, { name: trimmedName, description: trimmedDescription, playerName: playerName.trim() });
      let updated = created;
      if (photo) {
        const characterId = created.characters[created.characters.length - 1].id;
        const res = await fetch(`/api/campaigns/${campaignId}/characters/${characterId}/reference`, {
          method: "POST",
          headers: { "Content-Type": photo.type || "application/octet-stream" },
          body: photo,
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || `Photo upload failed (${res.status})`);
        updated = body;
      }
      onAdded(updated);
      setName("");
      setPlayerName("");
      setDescription("");
      setPhoto(null);
      if (fileInputRef.current) fileInputRef.current.value = "";
      setStatus({ text: `Added ${trimmedName}.`, error: false });
    } catch (err) {
      setStatus({ text: `Could not add character: ${(err as Error).message}`, error: true });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Section title="Add a character">
      <div className="grid gap-2 sm:grid-cols-3">
        <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Name" aria-label="Name" />
        <Input value={playerName} onChange={(e) => setPlayerName(e.target.value)} placeholder="Player (real name)" aria-label="Player" />
        <Input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Description (appearance, role, personality)" aria-label="Description" />
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <input
          ref={fileInputRef}
          type="file"
          accept="image/jpeg,image/png,image/webp"
          aria-label="Reference photo (optional)"
          className="text-xs text-text-muted"
          onChange={(e) => setPhoto(e.target.files?.[0] ?? null)}
        />
        <Button variant="primary" onClick={() => void submit()} disabled={submitting}>
          Add character
        </Button>
      </div>
      {status && <p className={`mt-2 text-sm ${status.error ? "text-state-error" : "text-text-muted"}`}>{status.text}</p>}
    </Section>
  );
}
