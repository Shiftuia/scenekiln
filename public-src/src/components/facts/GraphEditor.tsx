import { useEffect, useState } from "react";
import { Bot, Link2, Pencil, Plus, Trash2, UserRoundPlus } from "lucide-react";
import { Button, Input, Modal, Select, Textarea } from "../ui/index.js";
import type { FactEdge, FactNode, FactNodeType } from "../../lib/types.js";
import { connectionCount } from "./graph-editor-helpers.js";

export interface GraphEditorApi {
  createNode(input: Pick<FactNode, "name" | "description" | "type">): Promise<unknown>;
  updateNode(nodeId: string, input: Pick<FactNode, "name" | "description" | "type">): Promise<unknown>;
  deleteNode(nodeId: string, cascade: boolean): Promise<unknown>;
  createEdge(input: Pick<FactEdge, "fromId" | "toId" | "type" | "description">): Promise<unknown>;
  updateEdge(edgeId: string, input: Pick<FactEdge, "type" | "description">): Promise<unknown>;
  deleteEdge(edgeId: string): Promise<unknown>;
}

interface GraphEditorProps {
  api: GraphEditorApi;
  nodes: FactNode[];
  edges: FactEdge[];
  selectedNode: FactNode | null;
  selectedEdge: FactEdge | null;
  pendingConnection: { fromId: string; toId: string } | null;
  onCloseNode: () => void;
  onCloseEdge: () => void;
  onCloseConnection: () => void;
  onChanged: () => Promise<void>;
}

const NODE_TYPE_OPTIONS = ["character", "item", "place", "monster", "event", "faction", "quest"] as const satisfies readonly FactNodeType[];

function sourceIcon(origin?: FactNode["origin"]) {
  if (origin === "human_added") return <UserRoundPlus className="h-3.5 w-3.5" />;
  if (origin === "human_edited") return <Pencil className="h-3.5 w-3.5" />;
  return <Bot className="h-3.5 w-3.5" />;
}

function sourceLabel(origin?: FactNode["origin"]) {
  return origin === "human_added" ? "Added by a person" : origin === "human_edited" ? "Edited by a person" : "Extracted by the model";
}

/** Inline form error — kept local to the form so a failed submit never clears what the user typed. */
function FormError({ message }: { message: string | null }) {
  if (!message) return null;
  return <p className="mt-2 text-sm text-state-error">{message}</p>;
}

function NodeForm({ node, api, onDone }: { node: FactNode | null; api: GraphEditorApi; onDone: () => Promise<void> }) {
  const [name, setName] = useState(node?.name ?? "");
  const [description, setDescription] = useState(node?.description ?? "");
  const [type, setType] = useState<FactNodeType>(node?.type ?? "event");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setName(node?.name ?? "");
    setDescription(node?.description ?? "");
    setType(node?.type ?? "event");
    setError(null);
  }, [node]);

  async function submit() {
    if (!name.trim() || !description.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      if (node) await api.updateNode(node.id, { name: name.trim(), description: description.trim(), type });
      else await api.createNode({ name: name.trim(), description: description.trim(), type });
      await onDone();
    } catch (err) {
      setError((err as Error).message || "Could not save the fact. Nothing you typed was lost — try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <label className="block text-xs font-semibold uppercase tracking-wide text-text-faint">
        Type
        <Select className="mt-1" value={type} onChange={(event) => setType(event.target.value as FactNodeType)}>
          {NODE_TYPE_OPTIONS.map((value) => <option key={value} value={value}>{value}</option>)}
        </Select>
      </label>
      <label className="mt-3 block text-xs font-semibold uppercase tracking-wide text-text-faint">
        Name
        <Input className="mt-1" autoFocus value={name} onChange={(event) => setName(event.target.value)} maxLength={160} />
      </label>
      <label className="mt-3 block text-xs font-semibold uppercase tracking-wide text-text-faint">
        Description
        <Textarea className="mt-1 min-h-28" value={description} onChange={(event) => setDescription(event.target.value)} maxLength={4000} />
      </label>
      <FormError message={error} />
      <div className="mt-4 flex justify-end gap-2">
        <Button variant="primary" disabled={busy || !name.trim() || !description.trim()} onClick={() => void submit()}>
          {node ? "Save changes" : "Add fact"}
        </Button>
      </div>
    </>
  );
}

function EdgeForm({ edge, connection, nodes, api, onDone }: { edge: FactEdge | null; connection: { fromId: string; toId: string } | null; nodes: FactNode[]; api: GraphEditorApi; onDone: () => Promise<void> }) {
  const [type, setType] = useState(edge?.type ?? "related to");
  const [description, setDescription] = useState(edge?.description ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const from = nodes.find((node) => node.id === (edge?.fromId ?? connection?.fromId));
  const to = nodes.find((node) => node.id === (edge?.toId ?? connection?.toId));

  useEffect(() => {
    setType(edge?.type ?? "related to");
    setDescription(edge?.description ?? "");
    setError(null);
  }, [edge, connection]);

  async function submit() {
    if (!type.trim() || busy || (!edge && !connection)) return;
    setBusy(true);
    setError(null);
    try {
      if (edge) await api.updateEdge(edge.id, { type: type.trim(), description: description.trim() });
      else if (connection) await api.createEdge({ ...connection, type: type.trim(), description: description.trim() });
      await onDone();
    } catch (err) {
      setError((err as Error).message || "Could not save the connection. Nothing you typed was lost — try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <p className="text-sm text-text-muted"><strong className="text-text-primary">{from?.name ?? "Source"}</strong> <Link2 className="inline h-3.5 w-3.5" /> <strong className="text-text-primary">{to?.name ?? "Target"}</strong></p>
      <label className="mt-3 block text-xs font-semibold uppercase tracking-wide text-text-faint">
        Relationship
        <Input className="mt-1" autoFocus value={type} onChange={(event) => setType(event.target.value)} maxLength={160} />
      </label>
      <label className="mt-3 block text-xs font-semibold uppercase tracking-wide text-text-faint">
        Note <span className="normal-case font-normal">(optional)</span>
        <Textarea className="mt-1 min-h-24" value={description} onChange={(event) => setDescription(event.target.value)} maxLength={4000} />
      </label>
      <FormError message={error} />
      <div className="mt-4 flex justify-end gap-2">
        <Button variant="primary" disabled={busy || !type.trim()} onClick={() => void submit()}>{edge ? "Save connection" : "Add connection"}</Button>
      </div>
    </>
  );
}

/**
 * Human graph-edit UI. Confirmation is deliberately proportional, not
 * uniform (task requirement): deleting a fact with no live connections is a
 * single click, since undoing it is cheap (re-add the fact); deleting a
 * fact that has connections routes through a confirm dialog because that
 * also silently cascade-deletes every one of those connections server-side
 * (see CampaignGraphManager.deleteNode's cascade flag) — losing edges is the
 * expensive mistake here, not losing the node itself. There is no
 * undo/restore endpoint on the server (deletes are soft there, but nothing
 * exposes a restore route), so this UI does not offer an undo action for
 * deletes — the confirm dialog is the safeguard instead.
 */
export function GraphEditor({ api, nodes, edges, selectedNode, selectedEdge, pendingConnection, onCloseNode, onCloseEdge, onCloseConnection, onChanged }: GraphEditorProps) {
  const [adding, setAdding] = useState(false);
  const [deleting, setDeleting] = useState<FactNode | null>(null);
  const [busy, setBusy] = useState(false);
  const [busyError, setBusyError] = useState<string | null>(null);

  async function refreshAndClose(close: () => void) {
    await onChanged();
    close();
  }

  async function requestDeleteNode(node: FactNode) {
    if (connectionCount(edges, node.id) > 0) {
      setDeleting(node);
      return;
    }
    // No live connections — nothing to cascade, so a single click is enough.
    setBusy(true);
    setBusyError(null);
    try {
      await api.deleteNode(node.id, false);
      await refreshAndClose(onCloseNode);
    } catch (error) {
      setBusyError((error as Error).message || "Could not delete the fact.");
    } finally {
      setBusy(false);
    }
  }

  async function confirmDeleteNode() {
    if (!deleting || busy) return;
    setBusy(true);
    setBusyError(null);
    try {
      await api.deleteNode(deleting.id, true);
      await refreshAndClose(() => setDeleting(null));
      onCloseNode();
    } catch (error) {
      setBusyError((error as Error).message || "Could not delete the fact.");
    } finally {
      setBusy(false);
    }
  }

  async function deleteEdge() {
    if (!selectedEdge || busy) return;
    setBusy(true);
    setBusyError(null);
    try {
      await api.deleteEdge(selectedEdge.id);
      await refreshAndClose(onCloseEdge);
    } catch (error) {
      setBusyError((error as Error).message || "Could not delete the connection.");
    } finally {
      setBusy(false);
    }
  }

  const deletingConnections = deleting ? connectionCount(edges, deleting.id) : 0;

  return (
    <>
      {/* Offset right of React Flow's bottom-left zoom controls (Controls component in
          FactGraphCanvas) so "Add fact" never sits on top of the "−" zoom button. */}
      <button className="absolute left-16 bottom-3 z-10 inline-flex items-center gap-2 rounded-md bg-accent px-3 py-2 text-sm font-medium text-ink-950 shadow-raised-1 hover:bg-accent-strong" onClick={() => setAdding(true)}>
        <Plus className="h-4 w-4" /> Add fact
      </button>

      <Modal open={adding} onClose={() => setAdding(false)} title="Add fact">
        <NodeForm api={api} node={null} onDone={() => refreshAndClose(() => setAdding(false))} />
      </Modal>

      <Modal open={!!selectedNode} onClose={onCloseNode} title="Edit fact">
        {selectedNode && (
          <>
            <p className="flex items-center gap-1.5 text-xs text-text-faint" title={sourceLabel(selectedNode.origin)}>{sourceIcon(selectedNode.origin)} {sourceLabel(selectedNode.origin)}</p>
            <NodeForm api={api} node={selectedNode} onDone={() => refreshAndClose(onCloseNode)} />
            <div className="mt-5 border-t border-surface-4 pt-4">
              <Button variant="destructive" disabled={busy} onClick={() => void requestDeleteNode(selectedNode)}><Trash2 className="h-4 w-4" /> Delete fact</Button>
              <FormError message={busyError} />
            </div>
          </>
        )}
      </Modal>

      <Modal open={!!pendingConnection} onClose={onCloseConnection} title="Connect facts">
        <EdgeForm api={api} edge={null} connection={pendingConnection} nodes={nodes} onDone={() => refreshAndClose(onCloseConnection)} />
      </Modal>

      <Modal open={!!selectedEdge} onClose={onCloseEdge} title="Edit connection">
        {selectedEdge && (
          <>
            <EdgeForm api={api} edge={selectedEdge} connection={null} nodes={nodes} onDone={() => refreshAndClose(onCloseEdge)} />
            <div className="mt-5 border-t border-surface-4 pt-4">
              <Button variant="destructive" disabled={busy} onClick={() => void deleteEdge()}><Trash2 className="h-4 w-4" /> Delete connection</Button>
              <FormError message={busyError} />
            </div>
          </>
        )}
      </Modal>

      <Modal open={!!deleting} onClose={() => setDeleting(null)} title="Delete fact?">
        {deleting && (
          <>
            <p className="text-sm text-text-muted">
              Delete <strong className="text-text-primary">{deleting.name}</strong>? It has {deletingConnections} connection{deletingConnections === 1 ? "" : "s"} — {deletingConnections === 1 ? "it" : "they"} will be deleted with it.
            </p>
            <p className="mt-2 text-sm text-text-muted">This cannot be undone.</p>
            <FormError message={busyError} />
            <div className="mt-4 flex justify-end gap-2">
              <Button variant="ghost" disabled={busy} onClick={() => setDeleting(null)}>Cancel</Button>
              <Button variant="destructive" disabled={busy} onClick={() => void confirmDeleteNode()}>Delete fact</Button>
            </div>
          </>
        )}
      </Modal>
    </>
  );
}
