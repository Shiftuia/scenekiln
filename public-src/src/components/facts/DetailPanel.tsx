import { useMemo } from "react";
import { useNavigate } from "react-router-dom";
import { ArrowRight, History, Pencil, X } from "lucide-react";
import { Badge, Button, IconButton, Panel } from "../ui/index.js";
import { humanizeLabel } from "./graph-layout.js";
import type { CampaignGraph, FactChange, FactEdge, FactNode } from "../../lib/types.js";

interface DetailPanelProps {
  campaignId: string;
  graph: CampaignGraph;
  node: FactNode;
  onClose: () => void;
  onEdit: (node: FactNode) => void;
  onSelectNode: (nodeId: string) => void;
}

interface EdgeGroup {
  latest: FactEdge;
  history: FactEdge[]; // superseded revisions, oldest first
}

/** Groups a node's edges by the append-only supersede chain so the canvas's "latest edge only" rule (task 5 point 7) is visible here as history, not lost. */
function groupEdgesForNode(graph: CampaignGraph, nodeId: string): EdgeGroup[] {
  const related = graph.edges.filter((e) => e.fromId === nodeId || e.toId === nodeId);
  const supersededIds = new Set(related.map((e) => e.supersedes).filter(Boolean) as string[]);
  const latestEdges = related.filter((e) => !supersededIds.has(e.id));
  const byId = new Map(graph.edges.map((e) => [e.id, e] as const));
  return latestEdges.map((latest) => {
    const history: FactEdge[] = [];
    let cursor = latest.supersedes ? byId.get(latest.supersedes) : undefined;
    while (cursor) {
      history.unshift(cursor);
      cursor = cursor.supersedes ? byId.get(cursor.supersedes) : undefined;
    }
    return { latest, history };
  });
}

/** Baseline (pre-tracking) provenance is not shown at all — task 6 point 2: the same "Provenance predates tracking" caption on every baseline record just repeated with no information. */
function changeLabel(change?: FactChange): string | null {
  if (!change || change.action === "baseline") return null;
  const date = new Date(change.occurredAt);
  const when = Number.isNaN(date.getTime()) ? "an unknown date" : date.toLocaleDateString();
  const actor = change.actor === "human" ? "a person" : "the model";
  return `${change.action === "deleted" ? "Deleted" : "Changed"} by ${actor}${change.sessionId ? ` in session ${change.sessionId}` : " outside a session"} on ${when}`;
}

/** Redesigned node detail panel — name/type/aliases/description plus its edges with session/chunk provenance deep-linking into the Session tab (task 5 point 7). */
export function DetailPanel({ campaignId, graph, node, onClose, onEdit, onSelectNode }: DetailPanelProps) {
  const navigate = useNavigate();
  const nodeById = useMemo(() => new Map(graph.nodes.map((n) => [n.id, n] as const)), [graph.nodes]);
  const groups = useMemo(() => groupEdgesForNode(graph, node.id), [graph, node.id]);

  function goToProvenance(sessionId: string, chunkId?: string) {
    const params = new URLSearchParams({ campaign: campaignId, session: sessionId });
    if (chunkId) params.set("chunk", chunkId);
    void navigate(`/session?${params.toString()}`);
  }

  return (
    <Panel className="flex w-80 flex-col p-4">
      <div className="flex items-start justify-between gap-2">
        <div>
          <div className="flex items-center gap-1.5">
            <Badge tone={node.type}>{node.type}</Badge>
            {node.role && <Badge tone="neutral">{node.role.toUpperCase()}</Badge>}
          </div>
          <h2 className="mt-1 font-display text-xl text-text-primary">{humanizeLabel(node.name)}</h2>
        </div>
        <IconButton icon={<X className="h-4 w-4" />} label="Close detail panel" onClick={onClose} />
      </div>
      <Button variant="secondary" className="mt-3 self-start" onClick={() => onEdit(node)}>
        <Pencil className="h-3.5 w-3.5" /> Edit
      </Button>
      {node.aliases.length > 0 && <p className="mt-1 text-xs text-text-faint">aka {node.aliases.join(", ")}</p>}
      <p className="mt-3 text-sm leading-relaxed text-text-muted">{node.description || "No description yet."}</p>
      {changeLabel(node.lastChange) && <p className="mt-2 text-xs text-text-faint">{changeLabel(node.lastChange)}</p>}

      <div className="mt-4 flex-1 overflow-y-auto">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-text-faint">
          Connections ({groups.length})
        </h3>
        {groups.length === 0 && <p className="mt-2 text-sm text-text-faint">No connections yet.</p>}
        <ul className="mt-2 space-y-2">
          {groups.map(({ latest, history }) => {
            const otherId = latest.fromId === node.id ? latest.toId : latest.fromId;
            const other = nodeById.get(otherId);
            const outbound = latest.fromId === node.id;
            return (
              <li key={latest.id} className="rounded-md border border-surface-4 bg-surface-1 p-2 text-sm">
                <div className="flex items-center gap-1.5">
                  {outbound ? (
                    <>
                      <span className="text-accent-strong">{humanizeLabel(latest.type)}</span>
                      <ArrowRight className="h-3 w-3 text-text-faint" />
                    </>
                  ) : (
                    <ArrowRight className="h-3 w-3 rotate-180 text-text-faint" />
                  )}
                  <button
                    className="truncate font-medium text-text-primary hover:text-accent-strong"
                    onClick={() => other && onSelectNode(other.id)}
                  >
                    {humanizeLabel(other?.name ?? otherId)}
                  </button>
                  {!outbound && <span className="text-accent-strong">{humanizeLabel(latest.type)}</span>}
                </div>
                <p className="mt-1 text-xs text-text-muted">
                  {latest.description}
                  {latest.when === "past" && <span className="ml-1 italic text-text-faint">(recounted, earlier)</span>}
                  {latest.certainty === "low" && <span className="ml-1 italic text-text-faint">(possibly)</span>}
                  {(latest.certainty === "medium" || latest.certainty === "suspected") && <span className="ml-1 italic text-text-faint">(inferred)</span>}
                </p>
                {changeLabel(latest.lastChange) && <p className="mt-1 text-xs text-text-faint">{changeLabel(latest.lastChange)}</p>}
                <button
                  className="mt-1 text-xs text-text-faint underline decoration-dotted hover:text-accent-strong"
                  onClick={() => goToProvenance(latest.sessionId, latest.chunkId)}
                >
                  session {latest.sessionId}{latest.chunkId ? ` · chunk ${latest.chunkId}` : ""}
                </button>
                {history.length > 0 && (
                  <details className="mt-1">
                    <summary className="flex cursor-pointer items-center gap-1 text-xs text-text-faint hover:text-text-muted">
                      <History className="h-3 w-3" /> {history.length} earlier revision{history.length === 1 ? "" : "s"}
                    </summary>
                    <ul className="mt-1 space-y-1 border-l border-surface-4 pl-2">
                      {history.map((h) => (
                        <li key={h.id} className="text-xs text-text-faint">
                          {h.description}{" "}
                          <button className="underline decoration-dotted hover:text-accent-strong" onClick={() => goToProvenance(h.sessionId, h.chunkId)}>
                            (session {h.sessionId}{h.chunkId ? `, chunk ${h.chunkId}` : ""})
                          </button>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </li>
            );
          })}
        </ul>
      </div>
    </Panel>
  );
}
