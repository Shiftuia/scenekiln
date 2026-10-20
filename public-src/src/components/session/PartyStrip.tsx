import type { Campaign } from "../../lib/types.js";

function refUrl(ch: Campaign["characters"][number]) {
  return ch.referenceCropUrl || null;
}

interface PartyStripProps {
  campaign: Campaign | null;
  onSelect: (characterId: string) => void;
}

/** Ported from renderParty(): read-only party quick view, jumps to the party editor on click. */
export function PartyStrip({ campaign, onSelect }: PartyStripProps) {
  if (!campaign || campaign.characters.length === 0) return null;
  return (
    <div className="flex min-w-0 items-center gap-1.5 overflow-x-auto" aria-label="Party quick view">
      {campaign.characters.map((ch) => {
        const url = refUrl(ch);
        return (
          <button
            key={ch.id}
            type="button"
            onClick={() => onSelect(ch.id)}
            title={`${ch.name}${ch.playerName ? " — " + ch.playerName : ""} · edit in Settings`}
            className="flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-surface-5 bg-surface-3 py-0 pl-1 pr-3 text-xs font-medium text-text-primary hover:border-accent"
          >
            {url ? (
              <img src={url} alt="" className="h-6 w-6 rounded-full border border-surface-5 object-cover" />
            ) : (
              <span className="flex h-6 w-6 items-center justify-center rounded-full border border-surface-5 bg-surface-1 text-[10px] text-text-faint">
                {ch.name.slice(0, 1)}
              </span>
            )}
            <span className="max-w-[7rem] truncate">{ch.name}</span>
          </button>
        );
      })}
    </div>
  );
}
