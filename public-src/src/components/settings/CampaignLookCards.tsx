import { useEffect, useMemo, useRef, useState } from "react";
import { Button, Section, Toggle } from "../ui/index.js";
import { deleteJson, getJson, putJson } from "../../lib/api.js";
import type { Campaign } from "../../lib/types.js";

interface CampaignPhotoCardProps {
  campaignId: string;
  campaign: Campaign;
  onUpdated: () => void;
}

const ALLOWED_TYPES = ["image/jpeg", "image/png", "image/webp"];
const MAX_BYTES = 5 * 1024 * 1024;

/** Ported from #panelLook's campaign-photo block. */
export function CampaignPhotoCard({ campaignId, campaign, onUpdated }: CampaignPhotoCardProps) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [status, setStatus] = useState<{ text: string; error: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const photoUrl = useMemo(
    () => (campaign.campaignPhotoUrl ? `${campaign.campaignPhotoUrl}?t=${Date.now()}` : null),
    [campaign.campaignPhotoUrl, campaign.updatedAt],
  );

  async function handleUpload(file: File | undefined) {
    if (!file) return;
    if (file.type && !ALLOWED_TYPES.includes(file.type)) {
      setStatus({ text: `Unsupported file type (${file.type || "unknown"}). Use JPEG, PNG, or WebP.`, error: true });
      if (fileRef.current) fileRef.current.value = "";
      return;
    }
    if (file.size > MAX_BYTES) {
      setStatus({ text: `File is ${(file.size / (1024 * 1024)).toFixed(1)} MB — the limit is 5 MB. Choose a smaller image.`, error: true });
      if (fileRef.current) fileRef.current.value = "";
      return;
    }
    setBusy(true);
    setStatus({ text: "Uploading…", error: false });
    try {
      const res = await fetch(`/api/campaigns/${campaignId}/photo`, { method: "POST", headers: { "Content-Type": file.type || "application/octet-stream" }, body: file }).then(
        (r) => r.json().catch(() => ({ ok: false, error: `Upload failed (${r.status})` })),
      );
      if (res && res.ok === false) {
        setStatus({ text: "Error: " + res.error, error: true });
        return;
      }
      setStatus({ text: "Campaign photo updated for readiness and display.", error: false });
      onUpdated();
    } catch (err) {
      setStatus({ text: "Upload failed: " + (err as Error).message, error: true });
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  async function handleClear() {
    setBusy(true);
    try {
      await deleteJson(`/api/campaigns/${campaignId}/photo`);
      setStatus({ text: "Campaign photo cleared.", error: false });
      onUpdated();
    } catch (err) {
      setStatus({ text: "Could not clear campaign photo: " + (err as Error).message, error: true });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Section title="Campaign photo" defaultOpen>
      <p className="mb-2 text-xs text-text-faint">Required for session readiness and display. JPEG/PNG/WebP, max 5&nbsp;MB.</p>
      <div className="flex flex-wrap items-center gap-3">
        {photoUrl ? (
          <img src={photoUrl} alt="Campaign photo" className="h-21 w-32 rounded-md border border-surface-5 object-cover" />
        ) : (
          <span className="text-sm text-text-faint">No campaign photo uploaded.</span>
        )}
        <div className="space-y-2">
          <input ref={fileRef} type="file" accept="image/jpeg,image/png,image/webp" aria-label="Upload campaign photo" onChange={(e) => void handleUpload(e.target.files?.[0])} className="text-xs text-text-muted" />
          {campaign.campaignPhotoUrl && (
            <Button variant="destructive" onClick={() => void handleClear()} disabled={busy}>
              Clear photo
            </Button>
          )}
        </div>
      </div>
      {status && <p className={`mt-2 text-sm ${status.error ? "text-state-error" : "text-text-muted"}`}>{status.text}</p>}
    </Section>
  );
}

interface StylePromptCardProps {
  campaignId: string;
  campaign: Campaign;
  onUpdated: () => void;
}

/** Ported from #panelLook's game master + style prompt fields. */
export function CampaignLookCard({ campaignId, campaign, onUpdated }: StylePromptCardProps) {
  const [gameMasterName, setGameMasterName] = useState(campaign.gameMasterName || "");
  const [language, setLanguage] = useState(campaign.language || "ru");
  const [stylePresetId, setStylePresetId] = useState(campaign.stylePresetId || "cinematic");
  const [styleCustomText, setStyleCustomText] = useState(campaign.styleCustomText || "");
  const [allowBlood, setAllowBlood] = useState(campaign.allowBlood !== false);
  const [presets, setPresets] = useState<{ id: string; label: string; description: string }[]>([]);
  const [status, setStatus] = useState<{ text: string; error: boolean } | null>(null);

  useEffect(() => {
    setGameMasterName(campaign.gameMasterName || "");
    setLanguage(campaign.language || "ru");
    setStylePresetId(campaign.stylePresetId || "cinematic");
    setStyleCustomText(campaign.styleCustomText || "");
    setAllowBlood(campaign.allowBlood !== false);
  }, [campaign.id, campaign.gameMasterName, campaign.language, campaign.stylePresetId, campaign.styleCustomText, campaign.allowBlood]);

  useEffect(() => {
    void getJson<{ id: string; label: string; description: string }[]>("/api/style-presets").then(setPresets).catch(() => setPresets([]));
  }, []);

  async function saveGameMaster() {
    await putJson(`/api/campaigns/${campaignId}`, { gameMasterName: gameMasterName.trim() });
    onUpdated();
  }
  async function saveLanguage() {
    try {
      await putJson(`/api/campaigns/${campaignId}`, { language: language.trim() });
      setStatus({ text: "Speech-recognition language saved. The provider receives it as a recognition hint.", error: false });
      onUpdated();
    } catch (err) {
      setStatus({ text: "Could not save speech-recognition language: " + (err as Error).message, error: true });
    }
  }
  async function saveStyle() {
    try {
      const params = new URLSearchParams({ stylePresetId });
      if (stylePresetId === "custom") params.set("styleCustomText", styleCustomText.trim());
      const preview = await getJson<{ referencesOutOfStyle: number }>(`/api/campaigns/${campaignId}/style-preview?${params}`);
      if (preview.referencesOutOfStyle > 0) {
        const noun = preview.referencesOutOfStyle === 1 ? "character reference" : "character references";
        const proceed = window.confirm(
          `${preview.referencesOutOfStyle} ${noun} will no longer match this style. They'll be flagged "not in style" until regenerated. Save anyway?`,
        );
        if (!proceed) return;
      }
      await putJson(`/api/campaigns/${campaignId}`, { stylePresetId, styleCustomText: stylePresetId === "custom" ? styleCustomText.trim() : undefined });
      setStatus({ text: "Image style saved. Used by the next image request.", error: false });
      onUpdated();
    } catch (err) {
      setStatus({ text: "Could not save style prompt: " + (err as Error).message, error: true });
    }
  }
  async function saveAllowBlood(next: boolean) {
    setAllowBlood(next);
    try {
      await putJson(`/api/campaigns/${campaignId}`, { allowBlood: next });
      setStatus({ text: "Blood setting saved. Applies to the next image request.", error: false });
      onUpdated();
    } catch (err) {
      setAllowBlood(!next);
      setStatus({ text: "Could not save the blood setting: " + (err as Error).message, error: true });
    }
  }

  return (
    <Section title="Game master & style" defaultOpen>
      <div className="space-y-4">
        <div>
          <label className="mb-1 block text-xs font-semibold uppercase tracking-wide text-text-faint">Game Master</label>
          <div className="flex gap-2">
            <input
              className="w-64 rounded-md border border-surface-5 bg-surface-1 px-3 py-2 text-sm text-text-primary focus-visible:border-accent"
              value={gameMasterName}
              onChange={(e) => setGameMasterName(e.target.value)}
              placeholder="Optional real name"
            />
            <Button variant="secondary" onClick={() => void saveGameMaster()}>
              Save
            </Button>
          </div>
        </div>
        <div>
          <label className="mb-1 block text-xs font-semibold uppercase tracking-wide text-text-faint">Speech-recognition language</label>
          <div className="flex gap-2">
            <input
              className="w-64 rounded-md border border-surface-5 bg-surface-1 px-3 py-2 text-sm text-text-primary focus-visible:border-accent"
              value={language}
              onChange={(e) => setLanguage(e.target.value)}
              placeholder="ru"
              aria-describedby="speech-language-help"
            />
            <Button variant="secondary" onClick={() => void saveLanguage()}>
              Save
            </Button>
          </div>
          <p id="speech-language-help" className="mt-1 text-xs text-text-faint">BCP-47 hint (for example, ru, en, or he) sent to speech recognition. Mixed-language recognition remains provider-dependent.</p>
        </div>
        <div>
          <label className="mb-1 block text-xs font-semibold uppercase tracking-wide text-text-faint">Image style</label>
          <select
            className="w-full rounded-md border border-surface-5 bg-surface-1 px-3 py-2 text-sm text-text-primary focus-visible:border-accent"
            value={stylePresetId}
            onChange={(e) => setStylePresetId(e.target.value)}
          >
            {(presets.length ? presets : [{ id: "cinematic", label: "Cinematic (default)", description: "" }]).map((preset) => (
              <option key={preset.id} value={preset.id}>{preset.label}</option>
            ))}
          </select>
          {stylePresetId === "custom" && (
            <textarea
              rows={4}
              className="mt-2 w-full rounded-md border border-surface-5 bg-surface-1 px-3 py-2 text-sm text-text-primary focus-visible:border-accent"
              value={styleCustomText}
              onChange={(e) => setStyleCustomText(e.target.value)}
              maxLength={500}
              placeholder="Describe the rendering style…"
            />
          )}
          <div className="mt-3 rounded-md border border-surface-5 bg-surface-1 p-3">
            <Toggle
              id="allow-blood"
              checked={allowBlood}
              onChange={(e) => void saveAllowBlood(e.target.checked)}
              aria-describedby="allow-blood-help"
              label="Blood in scenes"
            />
            <p id="allow-blood-help" className="mt-1 text-xs text-text-faint">Blood on weapons and armor, wounds, pools of blood. No dismemberment or gore.</p>
          </div>
          <div className="mt-2 flex items-center gap-2">
            <Button variant="secondary" onClick={() => void saveStyle()}>
              Save image style
            </Button>
            {status && <span className={`text-xs ${status.error ? "text-state-error" : "text-text-muted"}`}>{status.text}</span>}
          </div>
        </div>
      </div>
    </Section>
  );
}
