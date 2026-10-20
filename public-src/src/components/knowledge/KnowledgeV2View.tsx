import React, { useState } from "react";
import type { CampaignCharacter, KnowledgeQaCitation } from "../../lib/types.js";
import { KnowledgeAskPanel } from "./KnowledgeAskPanel.js";
import { KnowledgeCardsPanel } from "./KnowledgeCardsPanel.js";
import { KnowledgeThreadsPanel } from "./KnowledgeThreadsPanel.js";
import { KnowledgeSessionNotesPanel } from "./KnowledgeSessionNotesPanel.js";
import { useKnowledgeCore } from "../../hooks/useKnowledgeV2.js";

interface KnowledgeV2ViewProps {
  campaignId: string;
  paidCallsEnabled: boolean;
  characters?: CampaignCharacter[];
}

type KnowledgeV2SubTab = "cards" | "threads" | "notes";

export function KnowledgeV2View({ campaignId, paidCallsEnabled, characters }: KnowledgeV2ViewProps) {
  const [activeTab, setActiveTab] = useState<KnowledgeV2SubTab>("cards");
  const [answerCitations, setAnswerCitations] = useState<KnowledgeQaCitation[]>([]);
  const { data: coreData, loading: coreLoading, error: coreError, reload: reloadCore } = useKnowledgeCore(campaignId);

  return (
    <div className="space-y-6">
      <KnowledgeAskPanel campaignId={campaignId} paidCallsEnabled={paidCallsEnabled} onCitationsChange={setAnswerCitations} />
      {/* Sub-navigation bar */}
      <div className="flex border-b border-border gap-2 pb-px" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "cards"}
          data-testid="subtab-cards"
          onClick={() => setActiveTab("cards")}
          className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors flex items-center gap-1.5 ${
            activeTab === "cards"
              ? "border-accent-strong text-accent-strong font-semibold"
              : "border-transparent text-text-muted hover:text-text-primary hover:border-border"
          }`}
        >
          Cards
          {coreData?.entities?.length ? (
            <span className="text-xs px-1.5 py-0.2 rounded-full bg-surface-2 text-text-muted font-mono">
              {coreData.entities.length}
            </span>
          ) : null}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "threads"}
          data-testid="subtab-threads"
          onClick={() => setActiveTab("threads")}
          className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors flex items-center gap-1.5 ${
            activeTab === "threads"
              ? "border-accent-strong text-accent-strong font-semibold"
              : "border-transparent text-text-muted hover:text-text-primary hover:border-border"
          }`}
        >
          Threads
          {coreData?.threads?.length ? (
            <span className="text-xs px-1.5 py-0.2 rounded-full bg-surface-2 text-text-muted font-mono">
              {coreData.threads.length}
            </span>
          ) : null}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "notes"}
          data-testid="subtab-notes"
          onClick={() => setActiveTab("notes")}
          className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors ${
            activeTab === "notes"
              ? "border-accent-strong text-accent-strong font-semibold"
              : "border-transparent text-text-muted hover:text-text-primary hover:border-border"
          }`}
        >
          Session Notes
        </button>
      </div>

      {/* Sub-panel content */}
      <div className="pt-2">
        {activeTab === "cards" && (
          <KnowledgeCardsPanel campaignId={campaignId} data={coreData} loading={coreLoading} error={coreError} onReload={reloadCore} citations={answerCitations} characters={characters} />
        )}
        {activeTab === "threads" && (
          <KnowledgeThreadsPanel campaignId={campaignId} onMutated={reloadCore} />
        )}
        {activeTab === "notes" && (
          <KnowledgeSessionNotesPanel campaignId={campaignId} onRefreshCore={reloadCore} paidCallsEnabled={paidCallsEnabled} />
        )}
      </div>
    </div>
  );
}
