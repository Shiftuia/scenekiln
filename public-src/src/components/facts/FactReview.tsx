import { useEffect, useState } from "react";
import { getJson, methodJson } from "../../lib/api.js";
import type { CampaignGraph, FactEdge, FactNode } from "../../lib/types.js";
import { graphEditorApi } from "../../hooks/useCampaignGraph.js";

export function reviewCandidates(graph: CampaignGraph, sessionId: string, includeMedium: boolean) {
  const pending = (level: string | undefined, status: string | undefined) => status !== "confirmed" && status !== "rejected" && (level === "low" || (includeMedium && (level === "medium" || level === "suspected")));
  return {
    nodes: graph.nodes.filter((n) => n.firstSeenSessionId === sessionId && pending(n.confidence, n.reviewStatus)),
    edges: graph.edges.filter((e) => e.sessionId === sessionId && pending(e.certainty, e.reviewStatus)),
  };
}

type ReviewItem = { kind: "node"; fact: FactNode } | { kind: "edge"; fact: FactEdge };
type ChunkEvidence = { who: string[]; target?: string | null; evidence?: { quote: string; timecode: string | null } | null };
type ReviewChunk = { id: string; evidence?: ChunkEvidence[] };

export function FactReview({ campaignId, sessionId, graph, onChanged }: { campaignId: string; sessionId: string; graph: CampaignGraph; onChanged: () => Promise<void> }) {
  const [includeMedium, setIncludeMedium] = useState(false);
  const [chunks, setChunks] = useState<ReviewChunk[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { nodes, edges } = reviewCandidates(graph, sessionId, includeMedium);
  const items: ReviewItem[] = [...edges.map((fact) => ({ kind: "edge" as const, fact })), ...nodes.map((fact) => ({ kind: "node" as const, fact }))].sort((a, b) => (a.kind === "edge" ? a.fact.chunkId ?? "" : "zzzz").localeCompare(b.kind === "edge" ? b.fact.chunkId ?? "" : "zzzz"));
  const names = new Map(graph.nodes.map((node) => [node.id, node.name]));
  const group = (item: ReviewItem) => item.kind === "edge" ? item.fact.chunkId ?? "" : "zzzz";

  useEffect(() => {
    let active = true;
    setChunks([]);
    getJson<{ chunks: ReviewChunk[] }>(`/api/campaigns/${encodeURIComponent(campaignId)}/sessions/${encodeURIComponent(sessionId)}/chunks`)
      .then((data) => { if (active) setChunks(data.chunks); })
      .catch(() => { if (active) setChunks([]); });
    return () => { active = false; };
  }, [campaignId, sessionId]);

  async function review(kind: "node" | "edge", ids: string[], decision: "confirmed" | "rejected") {
    if (!ids.length) return;
    setBusy(true);
    setError(null);
    try {
      await methodJson("POST", `/api/campaigns/${encodeURIComponent(campaignId)}/graph/review`, { kind, ids, decision });
      await onChanged();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function evidence(edge: FactEdge) {
    const chunk = chunks.find((c) => c.id === edge.chunkId);
    const events = chunk?.evidence;
    const from = names.get(edge.fromId)?.toLowerCase();
    const to = names.get(edge.toId)?.toLowerCase();
    const cited = events?.find((event) => event.evidence?.quote && from && to && [event.target, ...event.who].some((name) => name?.toLowerCase() === from) && [event.target, ...event.who].some((name) => name?.toLowerCase() === to))?.evidence;
    return cited ? <p className="text-xs text-text-muted">«{cited.quote}» — {edge.chunkId}{cited.timecode ? ` · ${cited.timecode}` : ""}</p> : <p className="text-xs text-text-faint">{edge.chunkId ?? "No chunk"} · quote unavailable</p>;
  }

  return <section className="rounded-lg border border-surface-4 p-4 space-y-3" aria-label="Review facts">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="font-display text-lg">Review facts · {items.length}</h2>
      <label className="text-sm"><input type="checkbox" checked={includeMedium} onChange={(e) => setIncludeMedium(e.target.checked)} /> Also show medium</label>
    </div>
    {error && <p role="alert" className="text-state-error">{error}</p>}
    {!items.length && <p className="text-sm text-text-muted">No facts pending review.</p>}
    {!!items.length && <button disabled={busy} className="rounded bg-accent px-3 py-1 text-ink-950 disabled:opacity-50" onClick={async () => {
      if (nodes.length) await review("node", nodes.map((n) => n.id), "confirmed");
      if (edges.length) await review("edge", edges.map((e) => e.id), "confirmed");
    }}>Confirm all</button>}
    {items.map(({ kind, fact }, index) => <div key={fact.id} className="border-t border-surface-4 pt-3 space-y-2">
      {(index === 0 || group(items[index - 1]) !== (kind === "edge" ? fact.chunkId ?? "" : "zzzz")) && <h3 className="text-sm font-semibold">{kind === "edge" ? `Chunk ${fact.chunkId ?? "unknown"}` : "Entities not tied to a chunk"}</h3>}
      <p className="text-sm">{kind === "node" ? `${fact.name}: ${fact.description}` : `${names.get(fact.fromId) ?? "?"} — ${fact.type} → ${names.get(fact.toId) ?? "?"}: ${fact.description}`}</p>
      {kind === "edge" && evidence(fact)}
      <div className="flex gap-3 text-sm">
        <button disabled={busy} onClick={() => void review(kind, [fact.id], "confirmed")}>Confirm</button>
        <button disabled={busy} onClick={() => void review(kind, [fact.id], "rejected")}>Reject</button>
        <button disabled={busy} onClick={() => {
          const editor = graphEditorApi(campaignId);
          const correction = window.prompt("Edit the description", fact.description);
          if (correction === null || !correction.trim()) return;
          setBusy(true);
          setError(null);
          const update = kind === "node" ? editor.updateNode(fact.id, { name: fact.name, type: fact.type, description: correction.trim() }) : editor.updateEdge(fact.id, { type: fact.type, description: correction.trim() });
          void update.then(() => review(kind, [fact.id], "confirmed")).then(onChanged).catch((err: Error) => setError(err.message)).finally(() => setBusy(false));
        }}>Fix</button>
      </div>
    </div>)}
  </section>;
}
