import { useState } from "react";
import { Section, Toggle } from "../ui/index.js";
import { prefersReducedMotion } from "../../lib/kenBurns.js";
import type { GlobalSettings } from "../../lib/types.js";

interface DisplayPreferencesCardProps {
  settings: GlobalSettings | null;
  onSave: (patch: Partial<GlobalSettings>) => Promise<unknown>;
}

/**
 * Image motion (Ken Burns) on/off — see docs/ken-burns.md. OS
 * prefers-reduced-motion always wins toward off; the toggle can turn
 * motion off even when the OS allows it, but can never turn it on when the
 * OS says reduce, so it's disabled (with an explanation) in that case.
 */
export function DisplayPreferencesCard({ settings, onSave }: DisplayPreferencesCardProps) {
  const [status, setStatus] = useState("");
  const osReducedMotion = prefersReducedMotion();
  const enabled = settings?.imageMotionEnabled ?? true;
  const focalCapEnabled = settings?.focalCapEnabled ?? false;
  const graphEnabled = settings?.knowledgeGraphEnabled === true;
  const journeyEnabled = settings?.journeyEnabled === true;
  const cardsEnabled = settings?.knowledgeCardsEnabled ?? true;

  async function toggle() {
    setStatus("Saving…");
    try {
      await onSave({ imageMotionEnabled: !enabled });
      setStatus("Saved.");
    } catch (err) {
      setStatus("Error: " + (err as Error).message);
    }
  }

  async function toggleFocalCap() {
    setStatus("Saving…");
    try {
      await onSave({ focalCapEnabled: !focalCapEnabled });
      setStatus("Saved.");
    } catch (err) {
      setStatus("Error: " + (err as Error).message);
    }
  }

  async function toggleGraph() {
    setStatus("Saving…");
    try {
      await onSave({ knowledgeGraphEnabled: !graphEnabled });
      setStatus("Saved.");
    } catch (err) {
      setStatus("Error: " + (err as Error).message);
    }
  }

  async function toggleJourney() {
    setStatus("Saving…");
    try {
      await onSave({ journeyEnabled: !journeyEnabled });
      setStatus("Saved.");
    } catch (err) {
      setStatus("Error: " + (err as Error).message);
    }
  }

  async function toggleCards() {
    setStatus("Saving…");
    try {
      await onSave({ knowledgeCardsEnabled: !cardsEnabled });
      setStatus("Saved.");
    } catch (err) {
      setStatus("Error: " + (err as Error).message);
    }
  }

  const notesEnabled = settings?.knowledgeNotesEnabled === true;

  async function toggleNotes() {
    setStatus("Saving…");
    try {
      await onSave({ knowledgeNotesEnabled: !notesEnabled });
      setStatus("Saved.");
    } catch (err) {
      setStatus("Error: " + (err as Error).message);
    }
  }

  return (
    <Section title="Display preferences" defaultOpen>
      <div className="flex items-center gap-3">
        <Toggle id="image-motion-toggle" checked={enabled && !osReducedMotion} disabled={osReducedMotion} onChange={() => void toggle()} />
        <label htmlFor="image-motion-toggle" className="text-sm font-semibold text-text-primary">
          Image motion (Ken Burns) {enabled && !osReducedMotion ? "on" : "off"}
        </label>
        {status && <span className="text-xs text-text-muted">{status}</span>}
      </div>
      {osReducedMotion && (
        <p className="mt-2 text-xs text-text-faint">Your OS is set to reduce motion, so image motion is off regardless of this setting.</p>
      )}
      <div className="mt-4 flex items-center gap-3">
        <Toggle id="focal-cap-toggle" checked={focalCapEnabled} onChange={() => void toggleFocalCap()} />
        <label htmlFor="focal-cap-toggle" className="text-sm font-semibold text-text-primary">
          Limit faces per frame {focalCapEnabled ? "on" : "off"}
        </label>
      </div>
      <p className="mt-1 text-xs text-text-faint">
        Limit the number of faces in a frame: cleaner composition, but someone may end up in the background.
      </p>
      <div className="mt-4 flex items-center gap-3">
        <Toggle id="knowledge-graph-toggle" checked={graphEnabled} onChange={() => void toggleGraph()} />
        <label htmlFor="knowledge-graph-toggle" className="text-sm font-semibold text-text-primary">
          Facts graph {graphEnabled ? "on" : "off"}
        </label>
      </div>
      <p className="mt-1 text-xs text-text-faint">
        Experimental — disabled by default since 2026-10-08, see ADR 0003
      </p>
      <div className="mt-2 flex items-center gap-3">
        <Toggle id="journey-toggle" checked={journeyEnabled} onChange={() => void toggleJourney()} />
        <label htmlFor="journey-toggle" className="text-sm font-semibold text-text-primary">
          Journey {journeyEnabled ? "on" : "off"}
        </label>
      </div>
      <p className="mt-1 text-xs text-text-faint">Disabled by default; the route map will be rebuilt from session notes.</p>
      <div className="mt-2 flex items-center gap-3">
        <Toggle id="knowledge-cards-toggle" checked={cardsEnabled} onChange={() => void toggleCards()} />
        <label htmlFor="knowledge-cards-toggle" className="text-sm font-semibold text-text-primary">
          Entity cards {cardsEnabled ? "on" : "off"}
        </label>
      </div>
      <p className="mt-1 text-xs text-text-faint">
        Two independent readings of each session's transcript: a queryable fact graph, and plain-prose cards (one per character/place/item/…). Each can run without the other.
      </p>
      <div className="mt-2 flex items-center gap-3">
        <Toggle id="knowledge-notes-toggle" checked={notesEnabled} onChange={() => void toggleNotes()} />
        <label htmlFor="knowledge-notes-toggle" className="text-sm font-semibold text-text-primary">
          Session notes {notesEnabled ? "on" : "off"}
        </label>
      </div>
      <p className="mt-1 text-xs text-text-faint">
        Knowledge v2 — session notes (ADR 0003)
      </p>
    </Section>
  );
}
