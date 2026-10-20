import { Badge } from "../../ui/index.js";
import { cn } from "../../../lib/cn.js";
import type { CampaignCharacter } from "../../../lib/types.js";

function refUrl(ch: CampaignCharacter) {
  return ch.referenceCropUrl || null;
}

interface CharacterTabsProps {
  characters: CampaignCharacter[];
  selectedId: string | null;
  dirtyIds: Set<string>;
  onSelect: (id: string) => void;
}

/** Ported from renderCharacterTabs(). */
export function CharacterTabs({ characters, selectedId, dirtyIds, onSelect }: CharacterTabsProps) {
  if (characters.length === 0) return <p className="text-sm text-text-faint">No characters yet — add one below.</p>;
  return (
    <div role="tablist" aria-label="Character to edit" className="mb-3 flex flex-wrap items-center gap-1.5 border-b border-surface-4 pb-2">
      {characters.map((ch) => {
        const active = ch.id === selectedId;
        const url = refUrl(ch);
        return (
          <button
            key={ch.id}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onSelect(ch.id)}
            className={cn(
              "flex items-center gap-1.5 rounded-t-lg border border-b-2 border-transparent px-2.5 py-1.5 text-sm font-medium",
              active ? "border-accent-muted border-b-accent bg-surface-3 text-text-primary" : "bg-surface-2 text-text-muted hover:text-text-primary",
            )}
          >
            {url ? (
              <img src={url} alt="" className="h-6 w-6 rounded-md border border-surface-5 object-cover" />
            ) : (
              <span className="flex h-6 w-6 items-center justify-center rounded-md border border-surface-5 bg-surface-1 text-[9px] text-text-faint">
                {ch.name.slice(0, 1)}
              </span>
            )}
            <span>{ch.name}</span>
            {url && (
              <Badge tone="success" className="px-1.5 py-0 text-[9px]">
                ref
              </Badge>
            )}
            {ch.referenceStyleStatus === "out_of_style" && (
              <Badge tone="error" className="px-1.5 py-0 text-[9px]">
                not in style
              </Badge>
            )}
            {dirtyIds.has(ch.id) && (
              <Badge tone="ember" className="px-1.5 py-0 text-[9px]">
                unsaved
              </Badge>
            )}
          </button>
        );
      })}
    </div>
  );
}
