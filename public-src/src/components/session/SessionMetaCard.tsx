import { useEffect, useState } from "react";
import { Button, Section, Select, Textarea } from "../ui/index.js";
import { getJson, patchJson } from "../../lib/api.js";
import type { Campaign, SessionStateSnapshot } from "../../lib/types.js";

const CAMPAIGN_STYLE_VALUE = "__campaign__";
const CUSTOM_STYLE_VALUE = "custom";

interface SessionMetaCardProps {
  state: SessionStateSnapshot;
  campaign: Campaign | null;
  onSaved: () => void;
}

/** Ported from #activeSessionMetaCard: name + opening-context editor for the active session, with dirty-tracking that survives live state pushes. */
export function SessionMetaCard({ state, campaign, onSaved }: SessionMetaCardProps) {
  const [name, setName] = useState(state.name || "");
  const [description, setDescription] = useState(state.initialDescription || "");
  const [dirtyName, setDirtyName] = useState(false);
  const [dirtyDescription, setDirtyDescription] = useState(false);
  const [status, setStatus] = useState("");

  const [presets, setPresets] = useState<{ id: string; label: string }[]>([]);
  const [styleChoice, setStyleChoice] = useState(state.stylePresetId ?? CAMPAIGN_STYLE_VALUE);
  const [styleCustomText, setStyleCustomText] = useState(state.styleCustomText || "");
  const [dirtyStyle, setDirtyStyle] = useState(false);
  const [styleStatus, setStyleStatus] = useState("");

  useEffect(() => {
    if (!dirtyName) setName(state.name || "");
    if (!dirtyDescription) setDescription(state.initialDescription || "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.sessionId, state.name, state.initialDescription]);

  useEffect(() => {
    if (!dirtyStyle) {
      setStyleChoice(state.stylePresetId ?? CAMPAIGN_STYLE_VALUE);
      setStyleCustomText(state.styleCustomText || "");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.sessionId, state.stylePresetId, state.styleCustomText]);

  useEffect(() => {
    void getJson<{ id: string; label: string }[]>("/api/style-presets").then(setPresets).catch(() => setPresets([]));
  }, []);

  async function save() {
    if (!state.sessionId || !state.campaignId) return;
    try {
      await patchJson(`/api/campaigns/${state.campaignId}/sessions/${state.sessionId}`, { name, initialDescription: description });
      setDirtyName(false);
      setDirtyDescription(false);
      setStatus("Session details saved.");
      onSaved();
    } catch (err) {
      setStatus("Could not save session details: " + (err as Error).message);
    }
  }

  async function saveStyle() {
    if (!state.sessionId || !state.campaignId) return;
    try {
      await patchJson(`/api/campaigns/${state.campaignId}/sessions/${state.sessionId}`, {
        stylePresetId: styleChoice === CAMPAIGN_STYLE_VALUE ? null : styleChoice,
        styleCustomText: styleChoice === CUSTOM_STYLE_VALUE ? styleCustomText.trim() : null,
      });
      setDirtyStyle(false);
      setStyleStatus("Style changed — takes effect from the next segment.");
      onSaved();
    } catch (err) {
      setStyleStatus("Could not save style: " + (err as Error).message);
    }
  }

  const campaignPresetLabel = presets.find((p) => p.id === (campaign?.stylePresetId || "cinematic"))?.label || "Cinematic";
  const hasOverride = !!state.stylePresetId;

  return (
    <>
      <Section title="Active session details">
        <div className="space-y-3">
          <div>
            <label className="mb-1 block text-xs font-semibold uppercase tracking-wide text-text-faint">Name</label>
            <input
              className="w-full rounded-md border border-surface-5 bg-surface-1 px-3 py-2 text-sm text-text-primary focus-visible:border-accent"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setDirtyName(true);
              }}
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-semibold uppercase tracking-wide text-text-faint">
              Opening context
            </label>
            <p className="mb-1 text-xs text-text-faint">
              Seeds the very first segment's scene only — no effect once a real scene exists after the first chunk.
            </p>
            <Textarea
              rows={2}
              value={description}
              onChange={(e) => {
                setDescription(e.target.value);
                setDirtyDescription(true);
              }}
            />
          </div>
          <div className="flex items-center gap-2">
            <Button variant="secondary" onClick={() => void save()}>
              Save changes
            </Button>
            {status && <span className="text-xs text-text-muted">{status}</span>}
          </div>
        </div>
      </Section>

      <Section title="Session style" defaultOpen={hasOverride}>
        <div className="space-y-3">
          {hasOverride ? (
            <p className="text-xs font-semibold text-state-paused">Session style: different from the campaign</p>
          ) : (
            <p className="text-xs text-text-faint">Style: same as the campaign ({campaignPresetLabel})</p>
          )}
          <div>
            <Select
              value={styleChoice}
              onChange={(e) => {
                setStyleChoice(e.target.value);
                setDirtyStyle(true);
              }}
            >
              <option value={CAMPAIGN_STYLE_VALUE}>Same as the campaign ({campaignPresetLabel})</option>
              {presets.map((preset) => (
                <option key={preset.id} value={preset.id}>{preset.label}</option>
              ))}
            </Select>
            {styleChoice === CUSTOM_STYLE_VALUE && (
              <Textarea
                rows={4}
                className="mt-2"
                value={styleCustomText}
                onChange={(e) => {
                  setStyleCustomText(e.target.value);
                  setDirtyStyle(true);
                }}
                maxLength={500}
                placeholder="Describe the rendering style…"
              />
            )}
            <p className="mt-1 text-xs text-text-faint">Applies to the next generated image — already-generated images aren't redrawn.</p>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="secondary" onClick={() => void saveStyle()}>
              Save style
            </Button>
            {styleStatus && <span className="text-xs text-text-muted">{styleStatus}</span>}
          </div>
        </div>
      </Section>
    </>
  );
}
