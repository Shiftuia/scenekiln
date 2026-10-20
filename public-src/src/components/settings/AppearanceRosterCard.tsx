import { useCallback, useEffect, useState } from "react";
import { Section } from "../ui/index.js";
import { CharacterTabs } from "./party/CharacterTabs.js";
import { CharacterEditor } from "./party/CharacterEditor.js";
import { AddCharacterForm } from "./party/AddCharacterForm.js";
import { updateDirtyIds } from "./party/character-dirty.js";
import type { Campaign } from "../../lib/types.js";

interface AppearanceRosterCardProps {
  campaignId: string;
  campaign: Campaign;
  onUpdated: (campaign: Campaign) => void;
  paidCallsEnabled: boolean;
}

/**
 * Ported from #panelChars: the "how the party looks" appearance roster
 * (scene analysis + image generation input).
 */
export function AppearanceRosterCard({ campaignId, campaign, onUpdated, paidCallsEnabled }: AppearanceRosterCardProps) {
  const [selectedId, setSelectedId] = useState<string | null>(campaign.characters[0]?.id ?? null);
  const [dirtyIds, setDirtyIds] = useState<Set<string>>(new Set());

  useEffect(() => {
    if (!campaign.characters.some((c) => c.id === selectedId)) setSelectedId(campaign.characters[0]?.id ?? null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [campaign.characters]);

  const selected = campaign.characters.find((c) => c.id === selectedId);

  const setDirty = useCallback((id: string, dirty: boolean) => {
    setDirtyIds((prev) => updateDirtyIds(prev, id, dirty));
  }, []);

  const handleDirtyChange = useCallback((dirty: boolean) => {
    if (selectedId) setDirty(selectedId, dirty);
  }, [selectedId, setDirty]);

  return (
    <Section title="Party appearance" defaultOpen>
      <p className="mb-3 text-xs text-text-faint">
        Appearance only — how the party looks for scene analysis and generated images. Presence in a scene is inferred from the narration, not from this list.
      </p>
      <CharacterTabs characters={campaign.characters} selectedId={selectedId} dirtyIds={dirtyIds} onSelect={setSelectedId} />
      {selected && (
        <CharacterEditor
          campaignId={campaignId}
          campaign={campaign}
          character={selected}
          onUpdated={onUpdated}
          onRemoved={onUpdated}
          onDirtyChange={handleDirtyChange}
          paidCallsEnabled={paidCallsEnabled}
        />
      )}
      <div className="mt-4">
        <AddCharacterForm campaignId={campaignId} onAdded={onUpdated} />
      </div>
    </Section>
  );
}
