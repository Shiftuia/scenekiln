import { useState } from "react";
import { Plus } from "lucide-react";
import { Button, Input, Select } from "../ui/index.js";
import type { CampaignSummary } from "../../lib/types.js";

interface CampaignSelectorProps {
  campaigns: CampaignSummary[];
  currentCampaignId: string | null;
  onSelect: (id: string) => void;
  onCreate: (name: string) => Promise<unknown>;
}

/** Ported from the topbar campaign <select> + "+ Campaign" inline form. */
export function CampaignSelector({ campaigns, currentCampaignId, onSelect, onCreate }: CampaignSelectorProps) {
  const [creating, setCreating] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [name, setName] = useState("");

  async function submit() {
    if (submitting) return;
    const trimmed = name.trim();
    if (!trimmed) return;
    setSubmitting(true);
    try {
      await onCreate(trimmed);
      setName("");
      setCreating(false);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      {campaigns.length === 0 ? (
        <span className="text-sm text-text-faint">No campaigns yet — create one</span>
      ) : (
        <Select value={currentCampaignId ?? ""} onChange={(e) => onSelect(e.target.value)} className="w-56">
          {campaigns.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name} ({c.characterCount} characters)
            </option>
          ))}
        </Select>
      )}
      {creating ? (
        <div className="flex items-center gap-2">
          <Input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Campaign name"
            className="w-44"
            disabled={submitting}
            onKeyDown={(e) => e.key === "Enter" && void submit()}
          />
          <Button variant="primary" onClick={() => void submit()} disabled={submitting}>
            Create
          </Button>
          <Button variant="ghost" onClick={() => setCreating(false)} disabled={submitting}>
            Cancel
          </Button>
        </div>
      ) : (
        <Button variant="secondary" onClick={() => setCreating(true)}>
          <Plus className="h-4 w-4" /> Campaign
        </Button>
      )}
    </div>
  );
}
