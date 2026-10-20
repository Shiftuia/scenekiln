import React, { useState } from "react";
import type { KnowledgeSessionNote } from "../../lib/types.js";
import { useKnowledgeNotes, knowledgeV2Api } from "../../hooks/useKnowledgeV2.js";
import { Skeleton, EmptyState } from "../ui/index.js";

interface KnowledgeSessionNotesPanelProps {
  campaignId: string;
  onRefreshCore?: () => void;
  paidCallsEnabled: boolean;
}

export function KnowledgeSessionNotesPanel({
  campaignId,
  onRefreshCore,
  paidCallsEnabled,
}: KnowledgeSessionNotesPanelProps) {
  const { notes, loading, error, reload } = useKnowledgeNotes(campaignId);
  const [estimateModal, setEstimateModal] = useState<{
    sessionId: number;
    sessionName?: string;
    loading: boolean;
    error: string | null;
    estimatedTokens?: number;
    estimatedCostUsd?: number;
    building?: boolean;
  } | null>(null);

  const api = knowledgeV2Api(campaignId);

  const handleOpenBuild = async (sessionId: number, sessionName?: string) => {
    setEstimateModal({
      sessionId,
      sessionName,
      loading: true,
      error: null,
    });
    try {
      const res = await api.estimateNotes(sessionId);
      setEstimateModal((prev) =>
        prev && prev.sessionId === sessionId
          ? {
              ...prev,
              loading: false,
              estimatedTokens: res.estimatedTokens,
              estimatedCostUsd: res.estimatedCostUsd,
            }
          : prev,
      );
    } catch (err) {
      setEstimateModal((prev) =>
        prev && prev.sessionId === sessionId
          ? {
              ...prev,
              loading: false,
              error: (err as Error).message || "Failed to fetch estimate",
            }
          : prev,
      );
    }
  };

  const handleConfirmBuild = async () => {
    if (!estimateModal) return;
    setEstimateModal((prev) => (prev ? { ...prev, building: true, error: null } : null));
    try {
      await api.buildNotes(estimateModal.sessionId);
      setEstimateModal(null);
      await reload();
      if (onRefreshCore) onRefreshCore();
    } catch (err) {
      setEstimateModal((prev) =>
        prev
          ? {
              ...prev,
              building: false,
              error: (err as Error).message || "Failed to build session notes",
            }
          : null,
      );
    }
  };

  const getStatusBadge = (status: KnowledgeSessionNote["status"]) => {
    switch (status) {
      case "done":
        return (
          <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-emerald-500/20 text-emerald-400 border border-emerald-500/30">
            done
          </span>
        );
      case "running":
        return (
          <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-blue-500/20 text-blue-400 border border-blue-500/30 animate-pulse">
            running
          </span>
        );
      case "failed":
        return (
          <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-rose-500/20 text-rose-400 border border-rose-500/30">
            failed
          </span>
        );
      case "skipped_insufficient_balance":
        return (
          <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-amber-500/20 text-amber-400 border border-amber-500/30" title="Skipped due to low balance">
            low balance
          </span>
        );
      case "pending":
      default:
        return (
          <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-zinc-500/20 text-zinc-400 border border-zinc-500/30">
            pending
          </span>
        );
    }
  };

  if (loading && notes.length === 0) {
    return <Skeleton className="h-64" />;
  }

  if (error) {
    return (
      <EmptyState
        title="Could not load session notes"
        description={error}
        action={
          <button
            className="text-sm text-accent-strong underline"
            onClick={() => void reload()}
          >
            Retry
          </button>
        }
      />
    );
  }

  if (notes.length === 0) {
    return (
      <EmptyState
        title="No session notes recorded"
        description="Run and end a session to generate notes, or use 'Build notes' to process recorded sessions."
      />
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-lg font-semibold text-text-primary">Session Notes</h2>
          <p className="text-xs text-text-faint">
            Per-session factual notes, verbatim quotes verification, and indexing status.
          </p>
        </div>
        <button
          onClick={() => void reload()}
          className="text-xs text-text-muted hover:text-text-primary px-2 py-1 rounded bg-surface-2 border border-border"
        >
          Refresh
        </button>
      </div>

      <div className="space-y-3">
        {notes.map((item) => {
          const verified = item.metrics.quotes_verified ?? 0;
          const total = item.metrics.quotes_total ?? 0;
          const quoteRate = total > 0 ? Math.round((verified / total) * 100) : null;
          const costDisplay =
            item.costUsd > 0
              ? `$${item.costUsd.toFixed(4)}`
              : item.metrics.tokens
                ? `~${item.metrics.tokens.toLocaleString()} tokens`
                : "—";

          return (
            <div
              key={item.sessionId}
              data-testid={`session-note-row-${item.sessionId}`}
              className="p-4 rounded-lg bg-surface-1 border border-border flex flex-col md:flex-row md:items-center justify-between gap-4"
            >
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <span className="font-semibold text-text-primary">
                    Session {item.sessionId}
                  </span>
                  {item.sessionName && (
                    <span className="text-text-muted text-sm">— {item.sessionName}</span>
                  )}
                  {getStatusBadge(item.status)}
                </div>

                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-text-muted">
                  <div>
                    Cost: <span className="text-text-primary font-mono">{costDisplay}</span>
                  </div>
                  <div>
                    Quotes:{" "}
                    <span className="text-text-primary font-mono">
                      {verified}/{total}
                    </span>
                    {quoteRate !== null && (
                      <span className="ml-1 text-text-faint">({quoteRate}%)</span>
                    )}
                  </div>
                  {typeof item.metrics.durationMs === "number" ? (
                    <div>
                      Time:{" "}
                      <span className="text-text-primary font-mono">
                        {(item.metrics.durationMs / 1000).toFixed(1)}s
                      </span>
                    </div>
                  ) : null}
                  {item.updatedAt && (
                    <div>
                      Updated:{" "}
                      <span className="text-text-faint font-mono">
                        {new Date(item.updatedAt).toLocaleDateString()}
                      </span>
                    </div>
                  )}
                </div>

                {item.error && (
                  <p className="text-xs text-rose-400 bg-rose-500/10 p-1.5 rounded border border-rose-500/20 mt-1">
                    {item.error}
                  </p>
                )}
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  data-testid={`build-notes-btn-${item.sessionId}`}
                  onClick={() => void handleOpenBuild(item.sessionId, item.sessionName)}
                  disabled={item.status === "running" || !paidCallsEnabled}
                  title={paidCallsEnabled ? undefined : "Paid calls are disabled on this instance — building notes needs an LLM call."}
                  className="px-3 py-1.5 rounded text-xs font-medium bg-surface-2 hover:bg-surface-3 border border-border text-text-primary transition-colors disabled:opacity-50"
                >
                  {item.status === "done" ? "Rebuild notes" : "Build notes"}
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {estimateModal && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
        >
          <div className="bg-surface-1 border border-border rounded-xl max-w-md w-full p-5 space-y-4 shadow-xl">
            <h3 className="font-semibold text-text-primary">
              Build Session Notes (Session {estimateModal.sessionId})
            </h3>

            {estimateModal.loading ? (
              <div className="space-y-2 py-4">
                <Skeleton className="h-4 w-3/4" />
                <Skeleton className="h-4 w-1/2" />
                <p className="text-xs text-text-muted">Calculating token count and estimate...</p>
              </div>
            ) : estimateModal.error ? (
              <div className="p-3 rounded bg-rose-500/10 border border-rose-500/20 text-rose-400 text-xs">
                {estimateModal.error}
              </div>
            ) : (
              <div className="space-y-3 text-sm">
                <p className="text-text-muted">
                  This will analyze the transcript for Session {estimateModal.sessionId} to extract entities, relations, threads, and verbatim citations.
                </p>
                <div className="p-3 rounded bg-amber-500/10 border border-amber-500/30 text-amber-300 text-xs space-y-1">
                  <div className="font-semibold">Paid Call Confirmation:</div>
                  <div>
                    This is a paid call, est.{" "}
                    <span className="font-bold text-text-primary">
                      ${(estimateModal.estimatedCostUsd ?? 0).toFixed(4)}
                    </span>{" "}
                    (~{(estimateModal.estimatedTokens ?? 0).toLocaleString()} tokens).
                  </div>
                </div>
              </div>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setEstimateModal(null)}
                disabled={estimateModal.building}
                className="px-3 py-1.5 text-xs rounded border border-border bg-surface-2 text-text-muted hover:text-text-primary"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="confirm-build-notes-btn"
                onClick={() => void handleConfirmBuild()}
                disabled={estimateModal.loading || !!estimateModal.error || estimateModal.building}
                className="px-3 py-1.5 text-xs rounded bg-accent-strong text-white font-medium hover:brightness-110 disabled:opacity-50"
              >
                {estimateModal.building ? "Building..." : "Confirm & Build"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
