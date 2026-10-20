import { useEffect, useState } from "react";
import { Button, Input, Panel, Textarea } from "../ui/index.js";

interface NewSessionFormProps {
  onCreate: (name: string, description: string, carryoverContext: string) => Promise<void>;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Deterministic "previously on…" recap from the campaign's most recent ended session (SessionSummary.carryover) — pre-fills "Where we left off", editable/clearable before creating. */
  suggestedCarryover?: string;
}

/** Ported from #newSessionFields / createSessionBtn. */
export function NewSessionForm({ onCreate, open: controlledOpen, onOpenChange, suggestedCarryover }: NewSessionFormProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = onOpenChange ?? setUncontrolledOpen;
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [carryoverContext, setCarryoverContext] = useState("");
  const [carryoverDirty, setCarryoverDirty] = useState(false);
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    if (!carryoverDirty) setCarryoverContext(suggestedCarryover ?? "");
  }, [suggestedCarryover, carryoverDirty]);

  if (!open) {
    return (
      <Button variant="primary" onClick={() => setOpen(true)}>
        + New session
      </Button>
    );
  }

  async function submit() {
    if (creating) return;
    setCreating(true);
    try {
      await onCreate(name.trim(), description.trim(), carryoverContext.trim());
      setName("");
      setDescription("");
      setCarryoverContext("");
      setCarryoverDirty(false);
      setOpen(false);
    } finally {
      setCreating(false);
    }
  }

  return (
    <Panel className="space-y-3 p-3">
      <div>
        <label className="mb-1 block text-xs font-semibold uppercase tracking-wide text-text-faint">Session name (optional)</label>
        <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Session 4 — Into the Mines" />
      </div>
      <div>
        <label className="mb-1 block text-xs font-semibold uppercase tracking-wide text-text-faint">Opening context (optional)</label>
        <Textarea rows={2} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="The party emerges from the cave, exhausted…" />
      </div>
      {(suggestedCarryover || carryoverContext) && (
        <div>
          <label className="mb-1 block text-xs font-semibold uppercase tracking-wide text-text-faint">Where we left off</label>
          <p className="mb-1 text-xs text-text-faint">Carried over from the last session — edit or clear if it's no longer accurate.</p>
          <Textarea
            rows={3}
            value={carryoverContext}
            onChange={(e) => {
              setCarryoverContext(e.target.value);
              setCarryoverDirty(true);
            }}
          />
        </div>
      )}
      <div className="flex gap-2">
        <Button variant="primary" onClick={() => void submit()} disabled={creating}>
          Create session
        </Button>
        <Button variant="ghost" onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
    </Panel>
  );
}
