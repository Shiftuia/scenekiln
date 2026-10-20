import { useEffect, useRef, useState } from "react";
import { Panel } from "../ui/index.js";

function describePresenceList(list: unknown[] | undefined): string {
  return (list || [])
    .map((c) => {
      if (typeof c === "string") return c;
      const entry = c as { name: string; present?: boolean; form?: string; condition?: string; current_action?: string };
      const bits: string[] = [];
      if (entry.present === false) bits.push("absent");
      if (entry.form) bits.push("form: " + entry.form);
      if (entry.condition) bits.push(entry.condition);
      if (entry.current_action) bits.push(entry.current_action);
      return bits.length ? `${entry.name} (${bits.join("; ")})` : entry.name;
    })
    .join(", ");
}

/** Ported from showChunkDetail(): fetches /api/campaigns/:campaignId/chunks/:id and renders the same lines. */
export function ChunkDetail({ campaignId, chunkId }: { campaignId: string | null; chunkId: string | null }) {
  const [text, setText] = useState<string | null>(null);
  const request = useRef(0);

  useEffect(() => {
    if (!chunkId || !campaignId) return;
    const id = ++request.current;
    setText(`Loading ${chunkId}…`);
    fetch(`/api/campaigns/${encodeURIComponent(campaignId)}/chunks/${encodeURIComponent(chunkId)}`)
      .then(async (res) => {
        const data = await res.json();
        if (id !== request.current) return;
        if (!res.ok || data.ok === false) {
          setText(`Could not load ${chunkId}: ${data.error || res.status}`);
          return;
        }
        const lines = [`Chunk ${data.id} — ${data.status}`];
        if (data.error) lines.push(`Error: ${data.error}`);
        if (data.skipReason) lines.push(`Reason: ${data.skipReason} (no analysis, no image)`);
        if (data.analysis) {
          lines.push(
            "",
            `Reason (generate_image=${data.analysis.generate_image}${data.analysis.image_class ? `, class=${data.analysis.image_class}` : ""}): ${data.analysis.reason}`,
          );
          if (data.analysis.promptVersion) lines.push(`Prompts: ${data.analysis.promptVersion}`);
          if (data.analysis.current_scene) {
            lines.push("", `Scene state: ${data.analysis.current_scene.location} — ${describePresenceList(data.analysis.current_scene.characters_present)}`);
          }
          lines.push("", `Summary: ${data.analysis.summary}`);
        }
        if (data.composedImagePrompt) lines.push("", "Prompt sent to the image model:", data.composedImagePrompt);
        if (data.analysis?.story?.defaultedFieldCount) {
          // Visibility of the lenient-coercion rescue (§3):
          // defaultedFields rides the story stage's own output (stage_results),
          // so this reads it straight off the already-fetched chunk payload —
          // no extra request.
          const fields = (data.analysis.story.defaultedFields as string[] | undefined) ?? [];
          const suffix = data.analysis.story.truncated ? " (the model's response was cut off by the token limit)" : "";
          lines.push("", `Some fields were filled automatically: ${fields.join(", ") || data.analysis.story.defaultedFieldCount}${suffix}.`);
        }
        if (data.speakerAttribution?.speakers?.length) {
          // Display rule (ADR 0002 / §5): only a `high`-
          // confidence entry ever names a character — the server already
          // redacts anything else to null.
          const speakerLines = data.speakerAttribution.speakers.map((s: { label: string; character: string | null }) => `${s.label}: ${s.character || "Player ?"}`);
          lines.push("", `Speakers (${data.speakerAttribution.strategy}):`, ...speakerLines);
        }
        lines.push("", "Transcript:", data.transcript || "(not available)");
        setText(lines.join("\n"));
      })
      .catch((err) => {
        if (id === request.current) setText(`Could not load ${chunkId}: ${err.message}`);
      });
  }, [campaignId, chunkId]);

  if (!chunkId) return <p className="text-sm text-text-faint">Click a chunk to see its transcript and analysis.</p>;
  return (
    <Panel className="max-h-72 overflow-auto p-3">
      {/* ph-no-capture: session content (transcript/analysis) must never enter a PostHog replay, masking or not. */}
      <pre className="ph-no-capture whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-text-muted">{text}</pre>
    </Panel>
  );
}
