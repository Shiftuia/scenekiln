import { useState } from "react";
import { CheckCircle2, Edit3, Pin, RefreshCw } from "lucide-react";
import { Badge, Button, EmptyState, Input, Modal, Panel, Skeleton, Textarea } from "../ui/index.js";
import { knowledgeV2Api, useKnowledgeCore, type KnowledgeCoreData } from "../../hooks/useKnowledgeV2.js";
import type { KnowledgeCoreThread } from "../../lib/types.js";

interface KnowledgeThreadsPanelProps {
  campaignId: string;
  data?: KnowledgeCoreData | null;
  loading?: boolean;
  error?: string | null;
  onReload?: () => Promise<void>;
  onMutated?: () => Promise<void> | void;
}

export function KnowledgeThreadsPanel({
  campaignId,
  data: propsData,
  loading: propsLoading,
  error: propsError,
  onReload: propsOnReload,
  onMutated,
}: KnowledgeThreadsPanelProps) {
  const coreHook = useKnowledgeCore(propsData !== undefined ? null : campaignId);
  const data = propsData !== undefined ? propsData : coreHook.data;
  const loading = propsLoading !== undefined ? propsLoading : coreHook.loading;
  const error = propsError !== undefined ? propsError : coreHook.error;
  const onReload = async () => {
    if (propsOnReload) await propsOnReload();
    else await coreHook.reload();
    if (onMutated) await onMutated();
  };
  const [statusFilter, setStatusFilter] = useState<string>("all");

  // Edit thread modal state
  const [editThread, setEditThread] = useState<KnowledgeCoreThread | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editSummary, setEditSummary] = useState("");
  const [editStatus, setEditStatus] = useState<string>("open");
  const [saving, setSaving] = useState(false);

  const api = knowledgeV2Api(campaignId);
  const threads = data?.threads ?? [];

  const filteredThreads = threads.filter((t) => {
    if (statusFilter === "all") return true;
    return t.status.toLowerCase() === statusFilter.toLowerCase();
  });

  async function handleTogglePin(t: KnowledgeCoreThread) {
    try {
      await api.updateThread(t.id, { pinned: !t.pinned });
      await onReload();
    } catch (err) {
      console.error("Failed to pin thread:", err);
    }
  }

  async function handleCloseThread(t: KnowledgeCoreThread) {
    try {
      await api.closeThread(t.id);
      await onReload();
    } catch (err) {
      console.error("Failed to close thread:", err);
    }
  }

  async function handleReopenThread(t: KnowledgeCoreThread) {
    try {
      await api.updateThread(t.id, { status: "open" });
      await onReload();
    } catch (err) {
      console.error("Failed to reopen thread:", err);
    }
  }

  function openEdit(t: KnowledgeCoreThread) {
    setEditThread(t);
    setEditTitle(t.title);
    setEditSummary(t.summary);
    setEditStatus(t.status);
  }

  async function handleSaveEdit() {
    if (!editThread || !editTitle.trim()) return;
    setSaving(true);
    try {
      await api.updateThread(editThread.id, {
        title: editTitle.trim(),
        summary: editSummary.trim(),
        status: editStatus,
      });
      setEditThread(null);
      await onReload();
    } catch (err) {
      console.error("Failed to update thread:", err);
    } finally {
      setSaving(false);
    }
  }

  if (loading && !data) {
    return (
      <div className="space-y-3">
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-28 w-full" />
        <Skeleton className="h-28 w-full" />
      </div>
    );
  }

  if (error) {
    return (
      <EmptyState
        title="Could not load threads"
        description={error}
        action={
          <Button variant="ghost" onClick={() => void onReload()}>
            Retry
          </Button>
        }
      />
    );
  }

  return (
    <div className="space-y-4">
      {/* Filter Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-surface-4 pb-3">
        <div className="flex items-center gap-1">
          {(["all", "open", "progressed", "closed"] as const).map((status) => {
            const count =
              status === "all"
                ? threads.length
                : threads.filter((t) => t.status.toLowerCase() === status).length;
            const active = statusFilter === status;
            return (
              <button
                key={status}
                type="button"
                onClick={() => setStatusFilter(status)}
                data-testid={`thread-filter-${status}`}
                className={`rounded-full px-3 py-1 text-xs font-medium capitalize transition-colors ${
                  active
                    ? "bg-accent text-accent-contrast shadow-sm"
                    : "bg-surface-2 text-text-muted hover:bg-surface-3 hover:text-text-primary"
                }`}
              >
                {status} ({count})
              </button>
            );
          })}
        </div>

        <div className="text-xs text-text-faint">
          {filteredThreads.length} of {threads.length} threads
        </div>
      </div>

      {/* Threads List */}
      {filteredThreads.length === 0 ? (
        <EmptyState
          title="No plot threads found"
          description={
            threads.length === 0
              ? "No threads extracted yet. Extract session notes to track quests, mysteries, and promises."
              : `No threads with status "${statusFilter}".`
          }
        />
      ) : (
        <div className="space-y-3">
          {filteredThreads.map((thread) => {
            const isClosed = thread.status.toLowerCase() === "closed";
            const isProgressed = thread.status.toLowerCase() === "progressed";
            const isGmEdited = thread.locked_fields && thread.locked_fields.length > 0;

            return (
              <Panel
                key={thread.id}
                className="flex flex-col justify-between space-y-3 p-4 transition-shadow hover:shadow-raised-1 sm:flex-row sm:items-center sm:space-y-0"
                data-testid={`thread-item-${thread.id}`}
              >
                <div className="space-y-1.5 pr-4">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3
                      className={`font-display font-semibold text-sm ${
                        isClosed ? "text-text-muted line-through" : "text-text-primary"
                      }`}
                    >
                      {thread.title}
                    </h3>

                    <Badge tone="accent">{thread.kind}</Badge>

                    <Badge
                      tone={isClosed ? "neutral" : isProgressed ? "accent" : "ember"}
                      data-testid={`thread-status-${thread.id}`}
                    >
                      {thread.status}
                    </Badge>

                    {isGmEdited && (
                      <Badge tone="neutral" data-testid="thread-gm-edited">
                        edited by GM
                      </Badge>
                    )}
                  </div>

                  {thread.summary && (
                    <p className="text-xs text-text-secondary leading-relaxed">
                      {thread.summary}
                    </p>
                  )}

                  <div className="flex items-center gap-2 text-[11px] text-text-faint">
                    {thread.opened_session_id && (
                      <span>Opened: S{thread.opened_session_id}</span>
                    )}
                    {thread.last_session_id && (
                      <span>· Last active: S{thread.last_session_id}</span>
                    )}
                    {thread.closed_session_id && (
                      <span>· Closed: S{thread.closed_session_id}</span>
                    )}
                  </div>
                </div>

                {/* Actions */}
                <div className="flex shrink-0 items-center gap-1.5 pt-2 sm:pt-0">
                  <button
                    type="button"
                    onClick={() => void handleTogglePin(thread)}
                    title={thread.pinned ? "Unpin thread" : "Pin thread"}
                    className={`rounded p-1.5 transition-colors ${
                      thread.pinned
                        ? "bg-accent/20 text-accent-strong"
                        : "text-text-muted hover:bg-surface-3 hover:text-text-primary"
                    }`}
                  >
                    <Pin className="h-4 w-4" />
                  </button>

                  <Button
                    variant="ghost"
                    onClick={() => openEdit(thread)}
                    data-testid={`edit-thread-${thread.id}`}
                    className="px-2 py-1 text-xs"
                  >
                    <Edit3 className="h-3 w-3" />
                    Edit
                  </Button>

                  {isClosed ? (
                    <Button
                      variant="ghost"
                      onClick={() => void handleReopenThread(thread)}
                      data-testid={`reopen-thread-${thread.id}`}
                      className="px-2 py-1 text-xs"
                    >
                      <RefreshCw className="h-3 w-3" />
                      Reopen
                    </Button>
                  ) : (
                    <Button
                      variant="ghost"
                      onClick={() => void handleCloseThread(thread)}
                      data-testid={`close-thread-${thread.id}`}
                      className="px-2 py-1 text-xs"
                    >
                      <CheckCircle2 className="h-3 w-3 text-state-ready" />
                      Close
                    </Button>
                  )}
                </div>
              </Panel>
            );
          })}
        </div>
      )}

      {/* Edit Thread Modal */}
      {editThread && (
        <Modal
          open={Boolean(editThread)}
          onClose={() => setEditThread(null)}
          title={`Edit Thread: ${editThread.title}`}
        >
          <div className="space-y-4">
            <div>
              <label htmlFor="edit-thread-title" className="text-xs font-semibold text-text-muted">
                Title
              </label>
              <Input
                id="edit-thread-title"
                value={editTitle}
                onChange={(e) => setEditTitle(e.target.value)}
                className="mt-1 w-full"
                data-testid="edit-thread-title-input"
              />
            </div>

            <div>
              <label htmlFor="edit-thread-status" className="text-xs font-semibold text-text-muted">
                Status
              </label>
              <select
                id="edit-thread-status"
                value={editStatus}
                onChange={(e) => setEditStatus(e.target.value)}
                className="mt-1 w-full rounded-md border border-surface-4 bg-surface-2 p-2 text-xs text-text-primary focus:border-accent focus:outline-none"
                data-testid="edit-thread-status-select"
              >
                <option value="open">open</option>
                <option value="progressed">progressed</option>
                <option value="closed">closed</option>
              </select>
            </div>

            <div>
              <label htmlFor="edit-thread-summary" className="text-xs font-semibold text-text-muted">
                Summary
              </label>
              <Textarea
                id="edit-thread-summary"
                value={editSummary}
                onChange={(e) => setEditSummary(e.target.value)}
                rows={3}
                className="mt-1 w-full text-xs"
                data-testid="edit-thread-summary-input"
              />
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <Button variant="ghost" onClick={() => setEditThread(null)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                onClick={() => void handleSaveEdit()}
                disabled={saving || !editTitle.trim()}
                data-testid="save-thread-button"
              >
                {saving ? "Saving..." : "Save"}
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
