import { useRef, useState } from "react";
import { Toggle } from "../ui/index.js";
import type { GlobalSettings } from "../../lib/types.js";

export function CampaignTransferCard({ campaignId, onImported, settings, onSave }: { campaignId?: string | null; onImported: (campaignId: string) => Promise<void>; settings: GlobalSettings | null; onSave: (patch: Partial<GlobalSettings>) => Promise<unknown> }) {
  const input = useRef<HTMLInputElement>(null);
  const [message, setMessage] = useState<string>();

  async function exportCampaign() {
    if (!campaignId) return;
    const response = await fetch(`/api/campaigns/${campaignId}/export`);
    if (!response.ok) throw new Error((await response.json() as { error?: string }).error ?? "Export failed");
    const url = URL.createObjectURL(await response.blob());
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `campaign-${campaignId}.scenekiln.json.gz`;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  async function importCampaign(file?: File) {
    if (!file) return;
    const response = await fetch("/api/campaigns/import", { method: "POST", headers: { "Content-Type": "application/gzip" }, body: file });
    const data = await response.json() as { campaignId?: string; imported?: boolean; skippedChangeEvents?: number; error?: string };
    if (!response.ok || !data.campaignId) throw new Error(data.error ?? "Import failed");
    await onImported(data.campaignId);
    const skipped = data.skippedChangeEvents ?? 0;
    const warning = skipped > 0 ? ` (${skipped} history event${skipped === 1 ? "" : "s"} for already-deleted facts were skipped)` : "";
    setMessage((data.imported ? "Campaign imported." : "This archive was already imported.") + warning);
  }

  return <section className="rounded-lg border border-surface-4 bg-surface-1 p-4 space-y-3">
    <div><h2 className="font-display text-lg">Campaign transfer</h2><p className="text-sm text-text-muted">Export one campaign or import its `.scenekiln.json.gz` archive. Raw audio is not included.</p></div>
    <div className="flex items-center gap-3"><Toggle id="export-images-toggle" checked={settings?.exportIncludeImages ?? false} disabled={!settings || settings.deploymentMode === "hosted"} onChange={() => void onSave({ exportIncludeImages: !settings?.exportIncludeImages }).catch((error) => setMessage(error.message))} /><label htmlFor="export-images-toggle" className="text-sm text-text-primary">Include images in export (experimental, large campaigns may fail to import)</label></div>
    <div className="flex gap-2"><button type="button" className="rounded bg-accent px-3 py-2 text-sm text-surface-0 disabled:opacity-50" disabled={!campaignId} onClick={() => void exportCampaign().catch((error) => setMessage(error.message))}>Export campaign</button><button type="button" className="rounded border border-surface-4 px-3 py-2 text-sm" onClick={() => input.current?.click()}>Import archive</button></div>
    {!settings?.exportIncludeImages && <p className="text-xs text-text-faint">Export without images</p>}
    <input ref={input} className="hidden" type="file" accept="application/gzip,.gz" onChange={(event) => void importCampaign(event.target.files?.[0]).catch((error) => setMessage(error.message))} />
    {message && <p className="text-sm text-text-muted" role="status">{message}</p>}
  </section>;
}
