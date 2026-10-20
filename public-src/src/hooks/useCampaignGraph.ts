import { useCallback, useEffect, useRef, useState } from "react";
import { deleteJson, getJson, methodJson, patchJson } from "../lib/api.js";
import type { CampaignGraph } from "../lib/types.js";
import type { GraphEditorApi } from "../components/facts/GraphEditor.js";

const EMPTY_GRAPH: CampaignGraph = { nodes: [], edges: [] };

/** Loads/reloads a campaign's fact graph. Ported from public/graph/app.js's loadGraph(). */
export function useCampaignGraph(campaignId: string | null) {
  const [graph, setGraph] = useState<CampaignGraph>(EMPTY_GRAPH);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef(0);

  const reload = useCallback(async () => {
    if (!campaignId) {
      setGraph(EMPTY_GRAPH);
      return;
    }
    const id = ++request.current;
    setLoading(true);
    setError(null);
    try {
      const data = await getJson<CampaignGraph>(`/api/campaigns/${encodeURIComponent(campaignId)}/graph`);
      if (id !== request.current) return;
      setGraph({ nodes: data.nodes ?? [], edges: data.edges ?? [] });
    } catch (err) {
      if (id !== request.current) return;
      setError((err as Error).message);
      setGraph(EMPTY_GRAPH);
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

  return { graph, loading, error, reload };
}

/** POST /api/campaigns/:id/graph/ask — see src/facts/ask.ts for the server side. */
export function askCampaignGraph(campaignId: string, question: string): Promise<{ answer: string; costUsd: number | null }> {
  return methodJson("POST", `/api/campaigns/${encodeURIComponent(campaignId)}/graph/ask`, { question });
}

/**
 * Human graph-edit API client — see src/server/server.ts's "fact graph human
 * edit API" section for the server routes this wraps. deleteNode's cascade
 * flag maps straight onto the server's ?cascade=true query param.
 */
export function graphEditorApi(campaignId: string): GraphEditorApi {
  const base = `/api/campaigns/${encodeURIComponent(campaignId)}/graph`;
  return {
    createNode: (input) => methodJson("POST", `${base}/nodes`, input),
    updateNode: (nodeId, input) => patchJson(`${base}/nodes/${encodeURIComponent(nodeId)}`, input),
    deleteNode: (nodeId, cascade) => deleteJson(`${base}/nodes/${encodeURIComponent(nodeId)}${cascade ? "?cascade=true" : ""}`),
    createEdge: (input) => methodJson("POST", `${base}/edges`, input),
    updateEdge: (edgeId, input) => patchJson(`${base}/edges/${encodeURIComponent(edgeId)}`, input),
    deleteEdge: (edgeId) => deleteJson(`${base}/edges/${encodeURIComponent(edgeId)}`),
  };
}
