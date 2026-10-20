import { useEffect, useState, type ReactNode } from "react";
import { Button, Input, Section, Toggle } from "../ui/index.js";
import type { GlobalSettings } from "../../lib/types.js";

interface TestModeCardProps {
  settings: GlobalSettings | null;
  sessionActive: boolean;
  onSave: (patch: Partial<GlobalSettings>) => Promise<unknown>;
}

const FIELDS: { key: keyof GlobalSettings; label: string }[] = [
  { key: "testSttModel", label: "STT (transcription)" },
  { key: "testAnalystModel", label: "Scene analyst" },
  { key: "testPromptWriterModel", label: "Prompt writer" },
  { key: "testFactExtractionModel", label: "Fact extraction" },
  { key: "testStoryModel", label: "Chunk story" },
  { key: "testGraphQaModel", label: "Graph Q&A" },
  { key: "testImageModel", label: "Image generation" },
  { key: "testVisualCardModel", label: "Visual cards" },
];

/**
 * Task 4: cheap-model overrides per category, plus the master toggle. The
 * toggle itself is disabled (with an explanation) while a session is active —
 * the server enforces the same rule independently (see TestModeLockedError),
 * this is only the UI-side half of that guard.
 */
export function TestModeCard({ settings, sessionActive, onSave }: TestModeCardProps) {
  const [form, setForm] = useState<Record<string, string>>({});
  const [status, setStatus] = useState("");

  useEffect(() => {
    if (!settings) return;
    setForm(Object.fromEntries(FIELDS.map((f) => [f.key, (settings[f.key] as string | undefined) ?? ""])));
  }, [settings]);

  async function toggleTestMode() {
    setStatus("Saving…");
    try {
      await onSave({ testMode: !settings?.testMode });
      setStatus("Saved.");
    } catch (err) {
      setStatus("Error: " + (err as Error).message);
    }
  }

  async function saveOverrides() {
    setStatus("Saving…");
    try {
      await onSave(form as Partial<GlobalSettings>);
      setStatus("Saved.");
    } catch (err) {
      setStatus("Error: " + (err as Error).message);
    }
  }

  return (
    <Section title="Test mode">
      <p className="mb-3 text-xs text-text-faint">
        When on, every model call (STT, analyst, prompt writer, fact extraction, graph Q&amp;A, image generation) routes to the
        cheap model configured below instead of the production model. Output quality is not the point — having something to
        test against is. Persists across restarts.
      </p>
      <div className="mb-4 flex items-center gap-3">
        <Toggle
          id="test-mode-toggle"
          checked={!!settings?.testMode}
          disabled={sessionActive}
          onChange={() => void toggleTestMode()}
        />
        <label htmlFor="test-mode-toggle" className="text-sm font-semibold text-text-primary">
          Test mode {settings?.testMode ? "on" : "off"}
        </label>
        {status && <span className="text-xs text-text-muted">{status}</span>}
      </div>
      {sessionActive && (
        <p className="mb-3 text-xs text-state-paused">A session is recording or paused — stop it before changing test mode.</p>
      )}
      <div className="grid gap-3">
        {FIELDS.map((f) => (
          <Field key={f.key} label={f.label}>
            <Input
              placeholder="(falls back to the production model)"
              value={form[f.key] ?? ""}
              onChange={(e) => setForm((prev) => ({ ...prev, [f.key]: e.target.value }))}
            />
          </Field>
        ))}
        <div>
          <Button variant="secondary" onClick={() => void saveOverrides()}>
            Save test-mode models
          </Button>
        </div>
      </div>
    </Section>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <label className="mb-1 block text-xs font-semibold uppercase tracking-wide text-text-faint">{label}</label>
      {children}
    </div>
  );
}
