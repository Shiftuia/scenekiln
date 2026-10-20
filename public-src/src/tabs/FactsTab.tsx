import { useEffect } from "react";
import { useSearchParams } from "react-router-dom";
import { useSessions } from "../hooks/useSessions.js";
import { reviewCandidates, FactReview } from "../components/facts/FactReview.js";
import { EmptyState, Skeleton } from "../components/ui/index.js";
import { useCampaignGraph } from "../hooks/useCampaignGraph.js";
import { FactGraphCanvas } from "../components/facts/FactGraphCanvas.js";
import { useSettings } from "../hooks/useSettings.js";
import { QaPanel } from "../components/facts/QaPanel.js";
import { CardsPanel } from "../components/cards/CardsPanel.js";
import { KnowledgeV2View } from "../components/knowledge/KnowledgeV2View.js";
import { useRecordingSession } from "../context/RecordingSessionContext.js";

/**
 * Knowledge tab: the fact graph and the
 * entity cards roster, side by side — "neither is the main one". Each panel
 * is independently gated by its own settings flag (knowledgeGraphEnabled /
 * knowledgeCardsEnabled); turning one off hides only that panel, with an
 * inline explanation, and stops that pipeline's provider calls (see
 * src/index.ts's enqueueFactsForEndedSession / enqueueCardsForEndedSession).
 */
export default function FactsTab() {
  const { currentCampaignId, currentCampaign, campaignsLoading } = useRecordingSession();
  const { settings } = useSettings();
  const { graph, loading: graphLoading, error, reload } = useCampaignGraph(currentCampaignId);
  const { sessions } = useSessions(currentCampaignId);
  const [params, setParams] = useSearchParams();
  const pendingCount = graph.nodes.filter((n) => n.confidence === "low" && n.reviewStatus !== "confirmed").length + graph.edges.filter((e) => e.certainty === "low" && e.reviewStatus !== "confirmed").length;
  const selectedSessionId = params.get("review");
  const notesEnabled = settings?.knowledgeNotesEnabled === true;
  const graphEnabled = settings?.knowledgeGraphEnabled === true;
  const cardsEnabled = settings?.knowledgeCardsEnabled !== false;
  const paidCallsEnabled = settings?.paidCallsEnabled === true;

  useEffect(() => {
    console.debug("[FactsTab] mounted");
    return () => console.debug("[FactsTab] unmounted");
  }, []);

  if (campaignsLoading) return <Skeleton className="h-96" />;

  if (!currentCampaignId) {
    return <EmptyState title="No campaign selected" description="Pick or create a campaign in the Session tab first." />;
  }

  // When knowledgeNotesEnabled is on, show Knowledge v2
  if (notesEnabled) {
    return (
      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <h1 className="font-display text-2xl text-text-primary">Knowledge</h1>
          <span className="text-xs px-2 py-0.5 rounded bg-accent-subtle text-accent-strong font-mono font-medium">
            v2
          </span>
        </div>
        <KnowledgeV2View campaignId={currentCampaignId} paidCallsEnabled={paidCallsEnabled} characters={currentCampaign?.characters} />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h1 className="font-display text-2xl text-text-primary">Knowledge</h1>
        {graphEnabled && !graphLoading && (
          <p className="text-xs text-text-faint">
            {graph.nodes.length} entit{graph.nodes.length === 1 ? "y" : "ies"}, {graph.edges.length} relation{graph.edges.length === 1 ? "" : "s"}
          </p>
        )}
      </div>

      {!graphEnabled && !cardsEnabled && (
        <EmptyState title="Both knowledge pipelines are off" description="Turn Facts graph and/or Entity cards back on in Settings → Display preferences." />
      )}

      <div className="grid grid-cols-1 gap-4 2xl:grid-cols-2">
        {graphEnabled ? (
          <div className="space-y-3">
            {error && (
              <EmptyState
                title="Could not load the fact graph"
                description={error}
                action={<button className="text-sm text-accent-strong underline" onClick={() => void reload()}>Retry</button>}
              />
            )}

            {!error && graphLoading && <Skeleton className="h-[calc(100dvh-220px)] min-h-[420px] max-h-[85vh]" />}

            {!error && !graphLoading && graph.nodes.length === 0 && (
              <EmptyState
                title="No facts extracted yet"
                description="Facts are extracted from a session's transcript when you stop recording. Run a session, then come back here — this is a normal empty state, not an error."
              />
            )}

            {!error && !graphLoading && <div className="space-y-3">
              <label className="text-sm text-text-muted">Review facts for session
                <select className="ml-2 rounded bg-surface-2 p-2" value={selectedSessionId ?? ""} onChange={(e) => setParams(e.target.value ? { review: e.target.value } : {})}>
                  <option value="">Select a session</option>
                  {sessions.filter((session) => {
                    const candidates = reviewCandidates(graph, session.id, false);
                    return candidates.nodes.length || candidates.edges.length || session.id === selectedSessionId;
                  }).map((session) => <option key={session.id} value={session.id}>{session.name || session.id}</option>)}
                </select>
              </label>
              {pendingCount > 0 && <span className="ml-2 rounded bg-state-paused/20 px-2 py-1 text-xs">{pendingCount} facts need review</span>}
              {selectedSessionId && <FactReview key={selectedSessionId} campaignId={currentCampaignId} sessionId={selectedSessionId} graph={graph} onChanged={reload} />}
            </div>}

            {!error && !graphLoading && graph.nodes.length > 0 && (
              <>
                <FactGraphCanvas campaignId={currentCampaignId} graph={graph} onGraphChanged={reload} />
                <QaPanel campaignId={currentCampaignId} graph={graph} paidCallsEnabled={settings?.paidCallsEnabled === true} />
              </>
            )}
          </div>
        ) : (
          <EmptyState title="Knowledge graph is disabled (see ADR 0003)" description="Entity cards remain available." />
        )}

        {cardsEnabled ? (
          <CardsPanel campaignId={currentCampaignId} />
        ) : (
          <EmptyState title="Entity cards are off" description="Turn them back on in Settings → Display preferences to see one card per character/place/item/…" />
        )}
      </div>
    </div>
  );
}
