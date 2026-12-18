import { useState } from "react";
import { Sparkles, Info, AlertCircle, FileText } from "lucide-react";
import { Button, Input, Modal, Panel, Skeleton, Badge } from "../ui/index.js";
import { knowledgeV2Api } from "../../hooks/useKnowledgeV2.js";
import { useSessions } from "../../hooks/useSessions.js";
import { captureEvent } from "../../lib/analytics.js";
import type { KnowledgeQaCitation, KnowledgeQaResult } from "../../lib/types.js";
import { ApiError } from "../../lib/api.js";

interface KnowledgeAskPanelProps {
  campaignId: string;
  paidCallsEnabled: boolean;
  onCitationsChange?: (citations: KnowledgeQaCitation[]) => void;
}

export function KnowledgeAskPanel({ campaignId, paidCallsEnabled, onCitationsChange }: KnowledgeAskPanelProps) {
  const { sessions } = useSessions(campaignId);
  const [question, setQuestion] = useState("");
  const [selectedSessionId, setSelectedSessionId] = useState<string>("");
  const [asking, setAsking] = useState(false);
  const [result, setResult] = useState<KnowledgeQaResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Citation modal state
  const [activeCitation, setActiveCitation] = useState<KnowledgeQaCitation | null>(null);
  const [fragmentText, setFragmentText] = useState<string | null>(null);
  const [fragmentLoading, setFragmentLoading] = useState(false);
  const [fragmentError, setFragmentError] = useState<string | null>(null);

  const api = knowledgeV2Api(campaignId);

  async function handleAsk(e: React.FormEvent) {
    e.preventDefault();
    const q = question.trim();
    if (!q || asking || !paidCallsEnabled) return;

    setAsking(true);
    setError(null);
    setResult(null);
    onCitationsChange?.([]);

    try {
      const sid = selectedSessionId ? (Number.isNaN(Number(selectedSessionId)) ? selectedSessionId : Number(selectedSessionId)) : undefined;
      const res = await api.ask(q, sid);
      setResult(res);
      onCitationsChange?.(res.citations);
      captureEvent("knowledge_ask_used", { scoped: sid !== undefined });
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 402 || /insufficient/i.test(err.message)) {
          setError("Insufficient balance: query cannot be answered. Top up your balance in Settings → Billing.");
        } else if (err.status === 409 || /disabled/i.test(err.message)) {
          setError(
            /paid_calls_disabled/i.test(err.message) || /paid calls are disabled/i.test(err.message)
              ? "Paid calls are disabled on this instance — answers need an LLM call."
              : "Knowledge layer v2 is disabled on this campaign or server.",
          );
        } else {
          setError(err.message);
        }
      } else {
        setError((err as Error).message);
      }
    } finally {
      setAsking(false);
    }
  }

  async function openCitation(c: KnowledgeQaCitation) {
    setActiveCitation(c);
    setFragmentText(null);
    setFragmentError(null);
    setFragmentLoading(true);

    try {
      const res = await api.getCitation(c.id);
      setFragmentText(res.citation.text);
    } catch (err) {
      setFragmentError((err as Error).message || "Could not load citation passage");
    } finally {
      setFragmentLoading(false);
    }
  }

  function closeCitation() {
    setActiveCitation(null);
    setFragmentText(null);
    setFragmentError(null);
  }

  const isNotInRecord =
    result?.answer === "Not in the record" ||
    // Intentional Russian: the server's localized "not in the record" reply for Russian campaigns.
    result?.answer === "В записях этого нет" ||
    (result && result.citations.length === 0 && result.confidence === "low");

  return (
    <div className="space-y-4">
      <Panel className="p-4">
        <form onSubmit={(e) => void handleAsk(e)} className="space-y-3">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
            <div className="flex-1">
              <label htmlFor="qa-question-input" className="sr-only">
                Ask a question
              </label>
              <Input
                id="qa-question-input"
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
                placeholder="Ask anything about campaign facts, quests, NPCs, or events..."
                className="w-full"
                disabled={asking || !paidCallsEnabled}
              />
            </div>

            <div className="flex items-center gap-2">
              <label htmlFor="qa-session-select" className="text-xs text-text-muted whitespace-nowrap">
                Scope:
              </label>
              <select
                id="qa-session-select"
                value={selectedSessionId}
                onChange={(e) => setSelectedSessionId(e.target.value)}
                disabled={asking}
                className="rounded-md border border-surface-4 bg-surface-2 px-2.5 py-1.5 text-xs text-text-primary focus:border-accent focus:outline-none"
              >
                <option value="">All sessions</option>
                {sessions.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name || `Session ${s.id}`}
                  </option>
                ))}
              </select>

              <Button
                type="submit"
                variant="primary"
                disabled={asking || !question.trim() || !paidCallsEnabled}
                title={paidCallsEnabled ? undefined : "Paid calls are disabled on this instance — answers need an LLM call."}
              >
                <Sparkles className="h-4 w-4" />
                {asking ? "Thinking..." : "Ask"}
              </Button>
            </div>
          </div>
        </form>
      </Panel>

      {!paidCallsEnabled && (
        <p className="text-xs text-text-faint" data-testid="ask-paid-calls-disabled-hint">
          Paid calls are disabled on this instance — answers need an LLM call.
        </p>
      )}

      {/* Error state (402, 409, or failure) */}
      {error && (
        <div
          role="alert"
          className="flex items-start gap-3 rounded-lg border border-state-failed/40 bg-state-failed/10 p-4 text-state-failed"
        >
          <AlertCircle className="h-5 w-5 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <h3 className="font-semibold text-sm">Query Failed</h3>
            <p className="text-xs text-text-primary/90">{error}</p>
          </div>
        </div>
      )}

      {/* Loading state */}
      {asking && (
        <Panel className="space-y-3 p-4">
          <Skeleton className="h-4 w-3/4" />
          <Skeleton className="h-4 w-1/2" />
          <div className="flex gap-2 pt-2">
            <Skeleton className="h-6 w-20 rounded-full" />
            <Skeleton className="h-6 w-24 rounded-full" />
          </div>
        </Panel>
      )}

      {/* Neutral state: Not in the record */}
      {!asking && result && isNotInRecord && (
        <Panel className="space-y-2 border-surface-4 bg-surface-2/60 p-4" data-testid="neutral-not-in-record">
          <div className="flex items-center gap-2 text-text-secondary">
            <Info className="h-4 w-4 text-text-muted" />
            <h3 className="font-medium text-sm">Not in the record</h3>
          </div>
          <p className="text-xs text-text-muted leading-relaxed">
            The campaign records and session notes do not contain verified information to answer this question.
            Claims without supporting evidence are omitted to avoid hallucinations.
          </p>
        </Panel>
      )}

      {/* Successful answer with citation chips */}
      {!asking && result && !isNotInRecord && (
        <Panel className="ph-no-capture space-y-4 p-4" data-testid="qa-answer-panel">
          <div className="flex items-center justify-between border-b border-surface-4 pb-2">
            <div className="flex items-center gap-2">
              <span className="font-display font-semibold text-text-primary text-sm">Answer</span>
              <Badge tone={result.confidence === "high" ? "accent" : "neutral"}>
                {result.confidence} confidence
              </Badge>
            </div>
            {result.costUsd !== undefined && result.costUsd !== null && (
              <span className="text-xs text-text-faint">
                ${result.costUsd.toFixed(4)}
              </span>
            )}
          </div>

          <div className="text-sm text-text-primary leading-relaxed whitespace-pre-wrap">
            {result.answer}
          </div>

          {result.citations.length > 0 && (
            <div className="space-y-2 pt-2">
              <span className="text-xs font-semibold uppercase tracking-wider text-text-muted">
                Citations
              </span>
              <div className="flex flex-wrap gap-2">
                {result.citations.map((c, i) => {
                  const label = c.chunkIndex !== null ? `S${c.sessionId} · chunk ${c.chunkIndex}` : `S${c.sessionId} · record`;
                  return (
                    <button
                      key={c.id || i}
                      type="button"
                      onClick={() => void openCitation(c)}
                      data-testid={`citation-chip-${i}`}
                      className="inline-flex items-center gap-1.5 rounded-full border border-accent/40 bg-accent/10 px-3 py-1 font-mono text-xs text-accent-strong transition-colors hover:bg-accent/20 hover:border-accent"
                    >
                      <FileText className="h-3 w-3" />
                      <span>{label}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </Panel>
      )}

      {/* Citation Fragment Modal */}
      {activeCitation && (
        <Modal
          open={Boolean(activeCitation)}
          onClose={closeCitation}
          title={`Citation: S${activeCitation.sessionId} · ${activeCitation.chunkIndex !== null ? `chunk ${activeCitation.chunkIndex}` : "note record"}`}
        >
          <div className="space-y-3">
            {fragmentLoading && (
              <div className="space-y-2 py-4">
                <Skeleton className="h-4 w-full" />
                <Skeleton className="h-4 w-5/6" />
                <Skeleton className="h-4 w-2/3" />
              </div>
            )}

            {fragmentError && (
              <div className="rounded border border-state-failed/30 bg-state-failed/10 p-3 text-xs text-state-failed">
                {fragmentError}
              </div>
            )}

            {!fragmentLoading && !fragmentError && fragmentText && (
              <div
                className="max-h-80 overflow-y-auto rounded bg-surface-1 p-3 text-xs text-text-primary leading-relaxed font-mono whitespace-pre-wrap"
                data-testid="citation-passage-text"
              >
                {fragmentText}
              </div>
            )}

            <div className="flex justify-end pt-2">
              <Button variant="ghost" onClick={closeCitation}>
                Close
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
