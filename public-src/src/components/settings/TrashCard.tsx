import { useEffect, useState } from "react";
import { Button } from "../ui/index.js";
import { getJson, methodJson, deleteJson } from "../../lib/api.js";
import type { TrashedSession } from "../../lib/types.js";

/**
 * Card step 1 ("Trash" section): soft-deleted sessions stay listed and
 * restorable here for their full 30-day window (retention-sweep-job.ts's
 * daily sweep purges them after that — see the card's ownAudit note). "Delete
 * forever now" (step 2) skips that wait and runs the exact same one-way
 * purge the sweep would eventually run, so it needs the same irreversible
 * confirmation the sweep itself never asks for.
 */
export function TrashCard({ campaignId }: { campaignId?: string | null }) {
  const [sessions, setSessions] = useState<TrashedSession[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [message, setMessage] = useState<string>();

  async function refresh() {
    if (!campaignId) { setSessions([]); return; }
    const rows = await getJson<TrashedSession[]>(`/api/campaigns/${encodeURIComponent(campaignId)}/sessions/trash`);
    setSessions(rows);
  }

  useEffect(() => { void refresh(); }, [campaignId]); // eslint-disable-line react-hooks/exhaustive-deps

  async function restore(session: TrashedSession) {
    if (!campaignId || busyId) return;
    setBusyId(session.id);
    setMessage(undefined);
    try {
      await methodJson("POST", `/api/campaigns/${encodeURIComponent(campaignId)}/sessions/${encodeURIComponent(session.id)}/restore`);
      await refresh();
    } catch (err) {
      setMessage((err as Error).message || "Could not restore the session.");
    } finally {
      setBusyId(null);
    }
  }

  async function purgeNow(session: TrashedSession) {
    if (!campaignId || busyId) return;
    if (!window.confirm(`Delete "${session.name || session.id}" forever now? This cannot be undone.`)) return;
    setBusyId(session.id);
    setMessage(undefined);
    try {
      await deleteJson(`/api/campaigns/${encodeURIComponent(campaignId)}/sessions/${encodeURIComponent(session.id)}/purge`);
      await refresh();
    } catch (err) {
      setMessage((err as Error).message || "Could not delete the session.");
    } finally {
      setBusyId(null);
    }
  }

  if (!campaignId) return null;

  return (
    <section className="rounded-lg border border-surface-4 bg-surface-1 p-4 space-y-3">
      <div>
        <h2 className="font-display text-lg">Trash</h2>
        <p className="text-sm text-text-muted">Deleted sessions stay recoverable here for 30 days, then they're permanently removed.</p>
      </div>
      {sessions.length === 0 ? (
        <p className="text-sm text-text-faint">Trash is empty.</p>
      ) : (
        <ul className="space-y-2">
          {sessions.map((session) => (
            <li key={session.id} className="flex items-center justify-between gap-3 rounded border border-surface-4 p-2 text-sm">
              <div className="min-w-0">
                <p className="truncate text-text-primary">{session.name || session.id}</p>
                <p className="text-xs text-text-faint">Deleted {new Date(session.deletedAt).toLocaleString()}{session.deletedBy ? ` by ${session.deletedBy}` : ""}</p>
              </div>
              <div className="flex shrink-0 gap-2">
                <Button variant="ghost" disabled={busyId === session.id} onClick={() => void restore(session)}>Restore</Button>
                <Button variant="destructive" disabled={busyId === session.id} onClick={() => void purgeNow(session)}>Delete forever</Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {message && <p role="alert" className="text-sm text-state-error">{message}</p>}
    </section>
  );
}
