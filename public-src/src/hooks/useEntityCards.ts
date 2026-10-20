import { useCallback, useEffect, useRef, useState } from "react";
import { deleteJson, getJson, methodJson, patchJson } from "../lib/api.js";
import type { EntityCard } from "../lib/types.js";

/** Loads/reloads a campaign's entity-card roster. Mirrors useCampaignGraph's shape — an independent pipeline, same hook contract. */
export function useEntityCards(campaignId: string | null) {
  const [cards, setCards] = useState<EntityCard[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef(0);

  const reload = useCallback(async () => {
    if (!campaignId) {
      setCards([]);
      return;
    }
    const id = ++request.current;
    setLoading(true);
    setError(null);
    try {
      const data = await getJson<EntityCard[]>(`/api/campaigns/${encodeURIComponent(campaignId)}/cards`);
      if (id !== request.current) return;
      setCards(data ?? []);
    } catch (err) {
      if (id !== request.current) return;
      setError((err as Error).message);
      setCards([]);
    } finally {
      if (id === request.current) setLoading(false);
    }
  }, [campaignId]);

  useEffect(() => {
    void reload();
    return () => {
      request.current++;
    };
  }, [reload]);

  return { cards, loading, error, reload };
}

export function cardsEditorApi(campaignId: string) {
  const base = `/api/campaigns/${encodeURIComponent(campaignId)}/cards`;
  return {
    review: (cardId: string, decision: "confirmed" | "rejected") => methodJson("POST", `${base}/review`, { cardId, decision }),
    create: (input: { name: string; type: string; description: string }) => methodJson("POST", base, input),
    update: (cardId: string, input: { name?: string; description?: string; type?: string }) => patchJson(`${base}/${encodeURIComponent(cardId)}`, input),
    remove: (cardId: string) => deleteJson(`${base}/${encodeURIComponent(cardId)}`),
  };
}
