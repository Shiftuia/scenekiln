import { useCallback, useEffect, useRef, useState } from "react";
import { call, getJson } from "../lib/api.js";
import { CURRENT_CAMPAIGN_KEY, resolveCurrentCampaignId } from "../lib/app-routing.js";
import type { Campaign, CampaignSummary } from "../lib/types.js";

/** Ported from loadCampaigns()/campaignSelect wiring in public/control/index.html. */
export function useCampaigns() {
  const [campaigns, setCampaigns] = useState<CampaignSummary[]>([]);
  const [currentCampaignId, setCurrentCampaignId] = useState<string | null>(null);
  const [currentCampaign, setCurrentCampaign] = useState<Campaign | null>(null);
  const [loading, setLoading] = useState(true);
  const detailsRequest = useRef(0);

  const loadCampaignDetails = useCallback(async (campaignId: string) => {
    const request = ++detailsRequest.current;
    const data = await getJson<Campaign>(`/api/campaigns/${campaignId}`);
    if (request !== detailsRequest.current) return;
    setCurrentCampaign(data);
  }, []);

  const loadCampaigns = useCallback(async () => {
    setLoading(true);
    try {
      const list = await getJson<CampaignSummary[]>("/api/campaigns");
      setCampaigns(list);
      const stored = localStorage.getItem(CURRENT_CAMPAIGN_KEY);
      const id = resolveCurrentCampaignId(stored, list);
      if (!id) {
        setCurrentCampaignId(null);
        setCurrentCampaign(null);
        return;
      }
      localStorage.setItem(CURRENT_CAMPAIGN_KEY, id);
      setCurrentCampaignId(id);
      await loadCampaignDetails(id);
    } finally {
      setLoading(false);
    }
  }, [loadCampaignDetails]);

  useEffect(() => {
    void loadCampaigns();
  }, [loadCampaigns]);

  const selectCampaign = useCallback(
    async (id: string) => {
      localStorage.setItem(CURRENT_CAMPAIGN_KEY, id);
      setCurrentCampaignId(id);
      await loadCampaignDetails(id);
    },
    [loadCampaignDetails],
  );

  const createCampaign = useCallback(
    async (name: string) => {
      const created = await call("/api/campaigns", { name });
      if (created && created.id) {
        await selectCampaign(created.id);
        await loadCampaigns();
      }
      return created;
    },
    [loadCampaigns, selectCampaign],
  );

  const refreshCurrentCampaign = useCallback(() => {
    if (currentCampaignId) return loadCampaignDetails(currentCampaignId);
    return Promise.resolve();
  }, [currentCampaignId, loadCampaignDetails]);

  return {
    campaigns,
    currentCampaignId,
    currentCampaign,
    loading,
    selectCampaign,
    createCampaign,
    refreshCurrentCampaign,
    reloadCampaigns: loadCampaigns,
  };
}
