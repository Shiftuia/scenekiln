import { useEffect, useState } from "react";
import { Button, Modal, Section, Textarea } from "../../ui/index.js";
import { deleteJson, getJson, methodJson, putJson } from "../../../lib/api.js";
import { ReferenceTile } from "./ReferenceTile.js";
import { CampaignPhotoCropDialog } from "./CampaignPhotoCropDialog.js";
import { isCharacterDirty } from "./character-dirty.js";
import type { Campaign, CampaignCharacter, CharacterReferenceImage } from "../../../lib/types.js";

interface CharacterEditorProps {
  campaignId: string;
  campaign: Campaign;
  character: CampaignCharacter;
  onUpdated: (campaign: Campaign) => void;
  onRemoved: (campaign: Campaign) => void;
  onDirtyChange: (dirty: boolean) => void;
  paidCallsEnabled: boolean;
}

function referenceCaption(reference: CharacterReferenceImage): string {
  const source = reference.source === "uploaded"
    ? "Your photo"
    : reference.source === "crop"
      ? "Crop from campaign photo"
      : reference.source === "stylized"
        ? "Stylized"
        : "Generated";
  return [source, reference.stylePresetId, reference.model, new Date(reference.createdAt).toLocaleDateString()].filter(Boolean).join(" · ");
}

function styleStatusBadge(character: CampaignCharacter) {
  if (character.referenceStyleStatus === "out_of_style") {
    return (
      <span className="mt-1 inline-block rounded-full border border-state-error/40 bg-state-error/15 px-2 py-0.5 text-[10px] font-semibold text-state-error">
        {character.referenceStyleGeneratedPresetId ? `Generated in another style: ${character.referenceStyleGeneratedPresetId}` : "Not in campaign style"}
      </span>
    );
  }
  if (character.referenceStyleStatus === "own_photo") {
    return (
      <span className="mt-1 inline-block rounded-full border border-state-paused/40 bg-state-paused/15 px-2 py-0.5 text-[10px] font-semibold text-state-paused">
        Your photo, not fitted to style
      </span>
    );
  }
  return null;
}

/** Ported from buildEditor() in public/control/index.html: name/player/description + reference-image upload, save, remove. */
export function CharacterEditor({ campaignId, campaign, character, onUpdated, onRemoved, onDirtyChange, paidCallsEnabled }: CharacterEditorProps) {
  const [name, setName] = useState(character.name);
  const [playerName, setPlayerName] = useState(character.playerName || "");
  const [description, setDescription] = useState(character.description || "");
  const [anchor, setAnchor] = useState(character.anchor || "");
  const [status, setStatus] = useState<{ text: string; error: boolean } | null>(null);
  const [saving, setSaving] = useState(false);
  const [references, setReferences] = useState<CharacterReferenceImage[]>([]);
  const [referencesLoading, setReferencesLoading] = useState(true);
  const [referenceError, setReferenceError] = useState<string | null>(null);
  const [referenceActionId, setReferenceActionId] = useState<string | null>(null);
  const [generating, setGenerating] = useState<"text" | "photo" | null>(null);
  const [removing, setRemoving] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [trashTarget, setTrashTarget] = useState<CharacterReferenceImage | null>(null);
  const [cropping, setCropping] = useState(false);

  useEffect(() => {
    setName(character.name);
    setPlayerName(character.playerName || "");
    setDescription(character.description || "");
    setAnchor(character.anchor || "");
    setStatus(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [character.id]);

  useEffect(() => {
    let current = true;
    setReferencesLoading(true);
    setReferenceError(null);
    void getJson<CharacterReferenceImage[]>(`/api/campaigns/${campaignId}/characters/${character.id}/references`)
      .then((items) => { if (current) setReferences(items); })
      .catch((err) => { if (current) setReferenceError((err as Error).message); })
      .finally(() => { if (current) setReferencesLoading(false); });
    return () => { current = false; };
  }, [campaignId, character.id, character.activeReferenceImageId]);

  const dirty = isCharacterDirty({ name, playerName, description, anchor }, character);
  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);

  const activeReference = references.find((reference) => reference.active);
  const url = activeReference?.url ?? null;

  async function handleSave() {
    const trimmedName = name.trim();
    const trimmedDescription = description.trim();
    if (!trimmedName || !trimmedDescription) {
      setStatus({ text: "Name and description are required to save.", error: true });
      return;
    }
    setSaving(true);
    try {
      const updated = await putJson(`/api/campaigns/${campaignId}/characters/${character.id}`, {
        name: trimmedName,
        description: trimmedDescription,
        playerName: playerName.trim(),
        anchor: anchor.trim(),
      });
      onUpdated(updated);
      setStatus({ text: `Saved ${trimmedName}. Used by the next image request.`, error: false });
    } catch (err) {
      setStatus({ text: `Could not save ${trimmedName || character.name}: ${(err as Error).message}`, error: true });
    } finally {
      setSaving(false);
    }
  }

  async function handleGenerate(usePhoto: boolean) {
    setGenerating(usePhoto ? "photo" : "text");
    setReferenceError(null);
    try {
      await methodJson("POST", `/api/campaigns/${campaignId}/characters/${character.id}/reference/generate`, { usePhoto });
      setReferences(await getJson<CharacterReferenceImage[]>(`/api/campaigns/${campaignId}/characters/${character.id}/references`));
    } catch (err) {
      setReferenceError((err as Error).message);
    } finally {
      setGenerating(null);
    }
  }

  function handleUploaded(updated: Campaign) {
    onUpdated(updated);
    void getJson<CharacterReferenceImage[]>(`/api/campaigns/${campaignId}/characters/${character.id}/references`).then(setReferences);
  }

  async function handleActivateReference(reference: CharacterReferenceImage) {
    if (reference.active) return;
    setReferenceActionId(reference.id);
    setReferenceError(null);
    try {
      const updated = await methodJson("POST", `/api/campaigns/${campaignId}/characters/${character.id}/references/${reference.id}/activate`);
      onUpdated(updated);
      setReferences((items) => items.map((item) => ({ ...item, active: item.id === reference.id })));
    } catch (err) {
      setReferenceError((err as Error).message);
    } finally {
      setReferenceActionId(null);
    }
  }

  async function confirmDeleteReference() {
    const reference = trashTarget;
    if (!reference) return;
    setReferenceActionId(reference.id);
    setReferenceError(null);
    try {
      await deleteJson(`/api/campaigns/${campaignId}/characters/${character.id}/references/${reference.id}`);
      setReferences((items) => items.filter((item) => item.id !== reference.id));
      setTrashTarget(null);
    } catch (err) {
      setReferenceError((err as Error).message);
    } finally {
      setReferenceActionId(null);
    }
  }

  async function handleRemoveCharacter() {
    setRemoving(true);
    try {
      const updated = await deleteJson(`/api/campaigns/${campaignId}/characters/${character.id}`);
      setConfirmRemove(false);
      onRemoved(updated);
    } catch (err) {
      setConfirmRemove(false);
      setStatus({ text: `Could not remove ${character.name}: ${(err as Error).message}`, error: true });
      setRemoving(false);
    }
  }

  return (
    <div className="space-y-4">
      <Section title="Who" defaultOpen>
        <div className="grid gap-3 sm:grid-cols-[1.1fr_0.8fr_1.5fr]">
          <div>
            <label className="mb-1 block text-xs font-semibold uppercase tracking-wide text-text-faint">Name</label>
            <input
              className="w-full rounded-md border border-surface-5 bg-surface-1 px-3 py-2 text-sm text-text-primary focus-visible:border-accent"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-semibold uppercase tracking-wide text-text-faint">Player (real name)</label>
            <input
              className="w-full rounded-md border border-surface-5 bg-surface-1 px-3 py-2 text-sm text-text-primary focus-visible:border-accent"
              value={playerName}
              onChange={(e) => setPlayerName(e.target.value)}
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-semibold uppercase tracking-wide text-text-faint">Description (role, personality)</label>
            <Textarea rows={2} value={description} onChange={(e) => setDescription(e.target.value)} />
          </div>
        </div>
        <div className="mt-3">
          <label className="mb-1 block text-xs font-semibold uppercase tracking-wide text-text-faint">Anchor (short visual tag, no name)</label>
          <input
            className="w-full rounded-md border border-surface-5 bg-surface-1 px-3 py-2 text-sm text-text-primary focus-visible:border-accent"
            placeholder="e.g. the stocky dwarf man with a braided beard"
            maxLength={200}
            value={anchor}
            onChange={(e) => setAnchor(e.target.value)}
          />
          <p className="mt-1 text-[11px] text-text-faint">
            3–5 concrete traits (build, hair, colour, a signature item) — no name. Used instead of the roster name in image prompts and in the reference sheet below.
          </p>
        </div>
      </Section>

      <Section title="Reference library" defaultOpen>
        <p className="mb-3 text-xs text-text-faint">
          The active reference is sent with scenes containing {character.name}. Uploads and crops save immediately and create new versions; older versions stay here.
        </p>

        <div className="grid gap-4 md:grid-cols-[minmax(220px,320px)_1fr]">
          <div>
            <ReferenceTile
              campaignId={campaignId}
              character={character}
              url={url}
              caption={
                url
                  ? `📷 Photo — used in scenes with ${character.name}`
                  : `✎ Description only — add a photo so ${character.name} stays recognisable`
              }
              onUploaded={handleUploaded}
            />
            {activeReference && <p className="mt-1 text-[10px] text-text-faint">{referenceCaption(activeReference)}</p>}
            {styleStatusBadge(character)}
            {!url && campaign.campaignPhotoUrl && (
              <Button variant="ghost" className="mt-2 px-2 py-1 text-xs" onClick={() => setCropping(true)}>
                Take from campaign photo
              </Button>
            )}
            <div className="mt-2 flex flex-col gap-1.5">
              <Button
                variant="ghost"
                className="px-2 py-1 text-xs"
                disabled={!paidCallsEnabled || generating !== null}
                title={paidCallsEnabled ? undefined : "Paid calls are disabled on this server"}
                onClick={() => void handleGenerate(false)}
              >
                {generating === "text" ? "Generating…" : "Generate in campaign style"}
              </Button>
              {url && (
                <Button
                  variant="ghost"
                  className="px-2 py-1 text-xs"
                  disabled={!paidCallsEnabled || generating !== null}
                  title={paidCallsEnabled ? undefined : "Paid calls are disabled on this server"}
                  onClick={() => void handleGenerate(true)}
                >
                  {generating === "photo" ? "Generating…" : "Restyle photo to campaign style"}
                </Button>
              )}
            </div>
          </div>

          <div className="space-y-3">
            {referencesLoading ? (
              <div role="status" className="h-24 animate-pulse rounded-md bg-surface-3 text-center text-xs leading-[6rem] text-text-faint">Loading history…</div>
            ) : references.length === 0 ? (
              <p className="text-xs text-text-faint">Version history will appear after the first upload.</p>
            ) : (
              <div className="flex gap-2 overflow-x-auto pb-2" aria-label="Reference version history">
                {references.map((reference) => (
                  <div key={reference.id} className={`w-28 shrink-0 rounded-md border p-1.5 ${reference.active ? "border-accent bg-surface-3" : "border-surface-5 bg-surface-2"}`}>
                    <button
                      type="button"
                      className="block w-full disabled:cursor-default"
                      aria-label={reference.active ? "Active reference" : `Make ${referenceCaption(reference)} active`}
                      disabled={reference.active || referenceActionId !== null}
                      onClick={() => void handleActivateReference(reference)}
                    >
                      <img src={reference.url} alt="" className="aspect-square w-full rounded object-cover" />
                    </button>
                    <p className="mt-1 line-clamp-2 text-[10px] leading-tight text-text-muted">{referenceCaption(reference)}</p>
                    {reference.active ? (
                      <span className="mt-1 block text-[10px] font-semibold text-accent">Active</span>
                    ) : (
                      <div className="mt-1 flex flex-col gap-1">
                        <button type="button" className="text-left text-[10px] text-accent hover:underline" disabled={referenceActionId !== null} onClick={() => void handleActivateReference(reference)}>Make active</button>
                        <button type="button" className="text-left text-[10px] text-state-error hover:underline" disabled={referenceActionId !== null} onClick={() => setTrashTarget(reference)}>Move to trash</button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
            {referenceError && <p role="alert" className="text-xs text-state-error">{referenceError}</p>}
          </div>
        </div>
      </Section>

      <div className="flex items-center gap-3 border-t border-surface-4 pt-3">
        <Button variant="primary" onClick={() => void handleSave()} disabled={saving}>
          Save {character.name}
        </Button>
        {status && <span className={`text-xs ${status.error ? "text-state-error" : "text-text-muted"}`}>{status.text}</span>}
        <div className="flex-1" />
        <Button variant="destructive" onClick={() => setConfirmRemove(true)} disabled={removing}>
          Remove character
        </Button>
      </div>

      <Modal open={confirmRemove} onClose={() => setConfirmRemove(false)} title="Remove character?">
        <p className="text-sm text-text-muted">
          Remove {character.name} from this campaign&apos;s visual context? Their reference history is deleted with them.
        </p>
        <div className="mt-4 flex items-center justify-end gap-2">
          <Button variant="ghost" onClick={() => setConfirmRemove(false)} disabled={removing}>Cancel</Button>
          <Button variant="destructive" onClick={() => void handleRemoveCharacter()} disabled={removing}>Remove character</Button>
        </div>
      </Modal>

      <Modal open={trashTarget !== null} onClose={() => setTrashTarget(null)} title="Move to trash?">
        <p className="text-sm text-text-muted">
          This reference version will be soft-deleted. It can only be trashed while inactive.
        </p>
        <div className="mt-4 flex items-center justify-end gap-2">
          <Button variant="ghost" onClick={() => setTrashTarget(null)} disabled={referenceActionId !== null}>Cancel</Button>
          <Button variant="destructive" onClick={() => void confirmDeleteReference()} disabled={referenceActionId !== null}>Move to trash</Button>
        </div>
      </Modal>

      {campaign.campaignPhotoUrl && (
        <CampaignPhotoCropDialog
          open={cropping}
          onClose={() => setCropping(false)}
          campaignId={campaignId}
          character={character}
          campaignPhotoUrl={campaign.campaignPhotoUrl}
          onCropped={(updated) => {
            setCropping(false);
            handleUploaded(updated);
          }}
        />
      )}
    </div>
  );
}
