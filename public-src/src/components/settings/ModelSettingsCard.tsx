import { useEffect, useState, type ReactNode } from "react";
import { Button, Input, Section, Toggle } from "../ui/index.js";
import type { GlobalSettings } from "../../lib/types.js";

interface ModelSettingsCardProps {
  settings: GlobalSettings | null;
  onSave: (patch: Partial<GlobalSettings>) => Promise<unknown>;
}

/** Ported from #panelSettings — model ids + chunk timing. */
export function ModelSettingsCard({ settings, onSave }: ModelSettingsCardProps) {
  const [form, setForm] = useState({
    analystModel: "",
    promptWriterModel: "",
    storyModel: "",
    transcriptionModel: "",
    imageModel: "",
    audioChunkDurationSeconds: 600,
    maxMinutesWithoutImage: 25,
    minChunkSeconds: 8,
    previousTranscriptTailEnabled: false,
    previousTranscriptTailChars: 1500,
  });
  const [status, setStatus] = useState("");

  useEffect(() => {
    if (!settings) return;
    setForm({
      analystModel: settings.analystModel || settings.openrouterModel || "",
      promptWriterModel: settings.promptWriterModel || "",
      storyModel: settings.storyModel || "google/gemini-3.1-flash-lite",
      transcriptionModel: settings.transcriptionModel || "",
      imageModel: settings.imageModel || "",
      audioChunkDurationSeconds: settings.audioChunkDurationSeconds,
      maxMinutesWithoutImage: settings.maxMinutesWithoutImage ?? 25,
      minChunkSeconds: settings.minChunkSeconds ?? 8,
      previousTranscriptTailEnabled: settings.previousTranscriptTailEnabled ?? false,
      previousTranscriptTailChars: settings.previousTranscriptTailChars ?? 1500,
    });
  }, [settings]);

  async function save() {
    setStatus("Saving…");
    try {
      await onSave(form);
      setStatus("Saved.");
    } catch (err) {
      setStatus("Error: " + (err as Error).message);
    }
  }

  return (
    <Section title="Models & recording" defaultOpen>
      <p className="mb-3 text-xs text-text-faint">Enter an OpenRouter model ID; changes apply on the next provider call, including during a session.</p>
      <div className="grid gap-3">
        <Field label={`Analyst model${settings?.llmProvider ? ` (via ${settings.llmProvider})` : ""}`}>
          <Input value={form.analystModel} onChange={(e) => setForm((f) => ({ ...f, analystModel: e.target.value }))} />
        </Field>
        <Field label={`Prompt-writer model${settings?.llmProvider ? ` (via ${settings.llmProvider})` : ""}`}>
          <Input value={form.promptWriterModel} onChange={(e) => setForm((f) => ({ ...f, promptWriterModel: e.target.value }))} />
        </Field>
        <Field label="Story model">
          <Input value={form.storyModel} onChange={(e) => setForm((f) => ({ ...f, storyModel: e.target.value }))} />
        </Field>
        <Field label={`Transcription model${settings?.transcriptionProvider ? ` (via ${settings.transcriptionProvider})` : ""}`}>
          <Input value={form.transcriptionModel} onChange={(e) => setForm((f) => ({ ...f, transcriptionModel: e.target.value }))} />
        </Field>
        <Field label="Image model">
          <Input value={form.imageModel} onChange={(e) => setForm((f) => ({ ...f, imageModel: e.target.value }))} />
        </Field>
        <div className="flex flex-wrap gap-4">
          <Field label="Chunk length (s)" hint="15–3600. Only applies to sessions started after saving; Continue keeps the session's own saved interval.">
            <Input
              type="number"
              min={15}
              max={3600}
              className="w-24"
              value={form.audioChunkDurationSeconds}
              onChange={(e) => setForm((f) => ({ ...f, audioChunkDurationSeconds: Number(e.target.value) }))}
            />
          </Field>
          <Field label="Maximum minutes without a new scene image" hint="5–240. Once exceeded, the analyst lowers its bar for a 'same location, new moment' image.">
            <Input
              type="number"
              min={5}
              max={240}
              className="w-24"
              value={form.maxMinutesWithoutImage}
              onChange={(e) => setForm((f) => ({ ...f, maxMinutesWithoutImage: Number(e.target.value) }))}
            />
          </Field>
          <Field label="Min chunk (s)" hint="0–120 (0 disables). Shorter/silent chunks are marked done as 'skipped' with no transcription call.">
            <Input
              type="number"
              min={0}
              max={120}
              className="w-24"
              value={form.minChunkSeconds}
              onChange={(e) => setForm((f) => ({ ...f, minChunkSeconds: Number(e.target.value) }))}
            />
          </Field>
        </div>
        <div className="flex flex-wrap items-end gap-4">
          <Toggle
            checked={form.previousTranscriptTailEnabled}
            onChange={(e) => setForm((f) => ({ ...f, previousTranscriptTailEnabled: e.target.checked }))}
            label="Give each segment the previous segment's transcript tail as context"
          />
          {form.previousTranscriptTailEnabled && (
            <Field label="Tail length (chars)" hint="200–6000. Ends at a line/sentence boundary; adds roughly this many extra input tokens to every analyst/story call.">
              <Input
                type="number"
                min={200}
                max={6000}
                className="w-24"
                value={form.previousTranscriptTailChars}
                onChange={(e) => setForm((f) => ({ ...f, previousTranscriptTailChars: Number(e.target.value) }))}
              />
            </Field>
          )}
        </div>
        <div className="flex items-center gap-2">
          <Button variant="primary" onClick={() => void save()}>
            Save settings
          </Button>
          {status && <span className="text-xs text-text-muted">{status}</span>}
        </div>
      </div>
    </Section>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div>
      <label className="mb-1 block text-xs font-semibold uppercase tracking-wide text-text-faint">{label}</label>
      {hint && <p className="mb-1 text-xs text-text-faint">{hint}</p>}
      {children}
    </div>
  );
}
