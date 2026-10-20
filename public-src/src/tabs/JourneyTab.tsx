import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { EmptyState, Skeleton } from "../components/ui/index.js";
import { useRecordingSession } from "../context/RecordingSessionContext.js";
import { useJourney } from "../hooks/useJourney.js";
import { JourneyCanvas } from "../components/journey/JourneyCanvas.js";
import { JOURNEY_THEMES, type JourneyTheme } from "../lib/types.js";
import { putJson } from "../lib/api.js";
import { prefersReducedMotion } from "../lib/kenBurns.js";

const THEME_LABELS: Record<JourneyTheme, string> = { neutral: "Neutral", fantasy: "Fantasy", cyberpunk: "Cyberpunk" };

/**
 * Journey: a route-map view of the campaign (stops = places, legs = time
 * between them), sibling tab to Facts (docs/architecture.md Journey
 * section). Read-only + one setting (theme).
 */
export default function JourneyTab() {
  const { currentCampaignId, currentCampaign, campaignsLoading, refreshCurrentCampaign } = useRecordingSession();
  const { journey, loading, error, reload } = useJourney(currentCampaignId);
  const [selectedStopId, setSelectedStopId] = useState<string | null>(null);
  const navigate = useNavigate();
  const reducedMotion = prefersReducedMotion();

  if (campaignsLoading) return <Skeleton className="h-96" />;
  if (!currentCampaignId) {
    return <EmptyState title="No campaign selected" description="Pick or create a campaign in the Session tab first." />;
  }

  const theme: JourneyTheme = currentCampaign?.journeyTheme ?? "neutral";
  const selectedStop = journey.stops.find((s) => s.id === selectedStopId);

  async function setTheme(next: JourneyTheme) {
    if (!currentCampaignId) return;
    await putJson(`/api/campaigns/${currentCampaignId}`, { journeyTheme: next });
    await refreshCurrentCampaign();
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h1 className="font-display text-2xl text-text-primary">Journey</h1>
        <label className="text-sm text-text-muted">
          Theme{" "}
          <select className="ml-2 rounded bg-surface-2 p-2" value={theme} onChange={(e) => void setTheme(e.target.value as JourneyTheme)}>
            {JOURNEY_THEMES.map((t) => <option key={t} value={t}>{THEME_LABELS[t]}</option>)}
          </select>
        </label>
      </div>

      {error && (
        <EmptyState title="Could not load the journey" description={error} action={
          <button className="text-sm text-accent-strong underline" onClick={() => void reload()}>Retry</button>
        } />
      )}

      {!error && loading && <Skeleton className="h-96" />}

      {!error && !loading && journey.stops.length === 0 && (
        <EmptyState title="The route will appear after the first scenes" description="Record a session to build a Journey from scene data." />
      )}

      {!error && !loading && journey.stops.length > 0 && (
        <JourneyCanvas journey={journey} theme={theme} reducedMotion={reducedMotion} onSelectStop={setSelectedStopId} />
      )}

      {selectedStop && (
        <div className="rounded-lg border border-surface-4 bg-surface-1 p-4 text-sm space-y-2">
          <div className="flex items-center justify-between">
            <h2 className="font-semibold text-text-primary">{selectedStop.name}</h2>
            <button className="text-xs text-text-faint" aria-label="Close" onClick={() => setSelectedStopId(null)}>×</button>
          </div>
          <p className="text-text-muted">Visits: {selectedStop.visitCount} · {new Date(selectedStop.firstVisitAt).toLocaleDateString()} — {new Date(selectedStop.lastVisitAt).toLocaleDateString()}</p>
          {selectedStop.summary && <p>{selectedStop.summary}</p>}
          {selectedStop.imageUrl && (
            <img
              src={selectedStop.imageUrl}
              alt={selectedStop.name}
              className="max-h-48 rounded"
              onError={(e) => {
                (e.currentTarget as HTMLElement).style.display = "none";
              }}
            />
          )}
          <button className="text-accent-strong underline" onClick={() => navigate("/facts")}>View in Facts</button>

        </div>
      )}
    </div>
  );
}
