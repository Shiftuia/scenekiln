import { useState } from "react";
import { useEntityCards, cardsEditorApi } from "../../hooks/useEntityCards.js";
import { EmptyState, Skeleton } from "../ui/index.js";
import type { EntityCard } from "../../lib/types.js";

const TYPE_LABELS: Record<string, string> = {
  character: "Character", place: "Place", item: "Item", faction: "Faction",
  monster: "Monster", event: "Event", quest: "Quest",
};

/**
 * Entity Cards roster for one campaign — independent of the
 * Facts graph: no React Flow canvas, no edges-as-rows; a card
 * is read as prose, its links are inline navigation, not a query surface.
 * Embeddable (KnowledgeTab renders it side by side with FactGraphCanvas) — no
 * page chrome of its own beyond its own heading.
 */
export function CardsPanel({ campaignId }: { campaignId: string }) {
  const { cards, loading, error, reload } = useEntityCards(campaignId);
  const [filter, setFilter] = useState<string>("");
  const [query, setQuery] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);

  const api = cardsEditorApi(campaignId);
  const visible = cards.filter((c) => (!filter || c.type === filter) && (!query || c.name.toLowerCase().includes(query.toLowerCase()) || c.aliases.some((a) => a.toLowerCase().includes(query.toLowerCase()))));
  const unreviewed = cards.filter((c) => c.confidence === "low" && c.reviewStatus === "unreviewed");

  async function review(cardId: string, decision: "confirmed" | "rejected") {
    setBusyId(cardId);
    try { await api.review(cardId, decision); await reload(); } finally { setBusyId(null); }
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <h2 className="font-display text-lg text-text-primary">Cards</h2>
        {!loading && <p className="text-xs text-text-faint">{cards.length} card{cards.length === 1 ? "" : "s"}</p>}
      </div>

      {error && (
        <EmptyState title="Could not load entity cards" description={error}
          action={<button className="text-sm text-accent-strong underline" onClick={() => void reload()}>Retry</button>} />
      )}

      {!error && loading && <Skeleton className="h-96" />}

      {!error && !loading && cards.length === 0 && (
        <EmptyState title="No cards yet" description="Cards are written from a session's transcript when you stop recording." />
      )}

      {!error && !loading && cards.length > 0 && (
        <>
          <div className="flex flex-wrap gap-2">
            <input className="rounded bg-surface-2 p-2 text-sm" placeholder="Search by name/alias" value={query} onChange={(e) => setQuery(e.target.value)} />
            <select className="rounded bg-surface-2 p-2 text-sm" value={filter} onChange={(e) => setFilter(e.target.value)}>
              <option value="">All types</option>
              {Object.entries(TYPE_LABELS).map(([t, l]) => <option key={t} value={t}>{l}</option>)}
            </select>
            {unreviewed.length > 0 && <span className="rounded bg-state-paused/20 px-2 py-1 text-xs">{unreviewed.length} need review</span>}
          </div>

          <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
            {visible.map((card) => <CardTile key={card.id} card={card} busy={busyId === card.id} onReview={review} nameOf={(id) => cards.find((c) => c.id === id)?.name} />)}
          </div>
        </>
      )}
    </div>
  );
}

function CardTile({ card, busy, onReview, nameOf }: { card: EntityCard; busy: boolean; onReview: (id: string, d: "confirmed" | "rejected") => void; nameOf: (id: string) => string | undefined }) {
  return (
    <div className="rounded-lg border border-surface-4 p-3 space-y-2">
      <div className="flex items-center justify-between">
        <h3 className="font-display text-base">{card.name}</h3>
        <span className="rounded bg-surface-2 px-2 py-0.5 text-xs">{TYPE_LABELS[card.type] ?? card.type}</span>
      </div>
      {card.aliases.length > 0 && <p className="text-xs text-text-faint">aka {card.aliases.join(", ")}</p>}
      <p className="text-sm text-text-muted">{card.description || "(no description yet)"}</p>
      {card.links.length > 0 && (
        <ul className="text-xs text-text-faint space-y-0.5">
          {card.links.map((l, i) => <li key={i}>{l.label}: {nameOf(l.cardId) ?? l.name}</li>)}
        </ul>
      )}
      {card.quotes.length > 0 && (
        <p className="text-xs italic text-text-faint">«{card.quotes[card.quotes.length - 1].text}»</p>
      )}
      {card.confidence === "low" && card.reviewStatus === "unreviewed" && (
        <div className="flex gap-3 text-sm">
          <button disabled={busy} onClick={() => onReview(card.id, "confirmed")}>Confirm</button>
          <button disabled={busy} onClick={() => onReview(card.id, "rejected")}>Reject</button>
        </div>
      )}
    </div>
  );
}
