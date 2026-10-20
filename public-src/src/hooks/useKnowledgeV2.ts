import { useCallback, useEffect, useRef, useState } from "react";
import { getJson, methodJson, patchJson } from "../lib/api.js";
import type {
  KnowledgeCoreEntity,
  KnowledgeCoreThread,
  KnowledgeSessionNote,
  KnowledgeCitationFragment,
  KnowledgeQaResult,
} from "../lib/types.js";

export interface KnowledgeCoreData {
  markdown: string;
  tokenCount: number;
  entities: KnowledgeCoreEntity[];
  threads: KnowledgeCoreThread[];
}

export function useKnowledgeCore(campaignId: string | null) {
  const [data, setData] = useState<KnowledgeCoreData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reqId = useRef(0);

  const reload = useCallback(async () => {
    if (!campaignId) {
      setData(null);
      return;
    }
    const current = ++reqId.current;
    setLoading(true);
    setError(null);
    try {
      const res = await getJson<{ ok: boolean } & KnowledgeCoreData>(
        `/api/campaigns/${encodeURIComponent(campaignId)}/knowledge/core`,
      );
      if (current !== reqId.current) return;
      setData({
        markdown: res.markdown ?? "",
        tokenCount: res.tokenCount ?? 0,
        entities: res.entities ?? [],
        threads: res.threads ?? [],
      });
    } catch (err) {
      if (current !== reqId.current) return;
      setError((err as Error).message);
      setData(null);
    } finally {
      if (current === reqId.current) setLoading(false);
    }
  }, [campaignId]);

  useEffect(() => {
    void reload();
    return () => {
      reqId.current++;
    };
  }, [reload]);

  return { data, loading, error, reload };
}

export function useKnowledgeNotes(campaignId: string | null) {
  const [notes, setNotes] = useState<KnowledgeSessionNote[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reqId = useRef(0);

  const reload = useCallback(async () => {
    if (!campaignId) {
      setNotes([]);
      return;
    }
    const current = ++reqId.current;
    setLoading(true);
    setError(null);
    try {
      const res = await getJson<{ ok: boolean; notes: KnowledgeSessionNote[] }>(
        `/api/campaigns/${encodeURIComponent(campaignId)}/knowledge/notes`,
      );
      if (current !== reqId.current) return;
      setNotes(res.notes ?? []);
    } catch (err) {
      if (current !== reqId.current) return;
      setError((err as Error).message);
      setNotes([]);
    } finally {
      if (current === reqId.current) setLoading(false);
    }
  }, [campaignId]);

  useEffect(() => {
    void reload();
    return () => {
      reqId.current++;
    };
  }, [reload]);

  return { notes, loading, error, reload };
}

export function knowledgeV2Api(campaignId: string) {
  const base = `/api/campaigns/${encodeURIComponent(campaignId)}/knowledge`;
  return {
    ask: (question: string, sessionId?: number | string): Promise<KnowledgeQaResult> => {
      const body: { question: string; sessionId?: number | string } = { question };
      if (sessionId !== undefined && sessionId !== "") body.sessionId = sessionId;
      return methodJson("POST", `${base}/ask`, body);
    },
    getCitation: (id: string): Promise<{ ok: boolean; citation: KnowledgeCitationFragment }> =>
      getJson<{ ok: boolean; citation: KnowledgeCitationFragment }>(`${base}/citations/${encodeURIComponent(id)}`),
    updateEntity: (
      id: string,
      patch: {
        canonical_name?: string;
        name?: string;
        aliases?: string[];
        summary?: string;
        current_status?: string;
        status?: string;
        pinned?: boolean;
        kind?: string;
      },
    ) => patchJson(`${base}/entities/${encodeURIComponent(id)}`, patch),
    mergeEntity: (id: string, intoId: string) =>
      methodJson("POST", `${base}/entities/${encodeURIComponent(id)}/merge`, { intoId }),
    splitEntity: (id: string, payload: { newName?: string; name?: string; aliasesOrSourceIds: string[] }) =>
      methodJson("POST", `${base}/entities/${encodeURIComponent(id)}/split`, payload),
    updateThread: (
      id: string,
      patch: {
        title?: string;
        summary?: string;
        status?: "open" | "progressed" | "closed" | string;
        pinned?: boolean;
      },
    ) => patchJson(`${base}/threads/${encodeURIComponent(id)}`, patch),
    closeThread: (id: string) => methodJson("POST", `${base}/threads/${encodeURIComponent(id)}/close`),
    estimateNotes: (sessionId: number | string) =>
      getJson<{ ok: boolean; estimatedTokens: number; estimatedCostUsd: number }>(
        `${base}/notes/${encodeURIComponent(sessionId)}/estimate`,
      ),
    buildNotes: (sessionId: number | string) =>
      methodJson("POST", `${base}/notes/${encodeURIComponent(sessionId)}/build`),
  };
}
