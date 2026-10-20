import { useEffect, useState } from "react";
import { Section } from "../ui/index.js";
import { getJson } from "../../lib/api.js";

interface MonthEstimateLine {
  label: string;
  providerCostMicros: number;
}
interface MonthEstimate {
  lines: MonthEstimateLine[];
  providerCostMicros: number;
  platformFeeMicros: number;
  totalOutlayMicros: number;
}

function formatUsd(micros: number): string {
  return `$${(micros / 1_000_000).toFixed(2)}`;
}

/**
 * Self-host-only settings-page cost calculator ("Your costs at providers"
 * per the task brief) — same GET /api/pricing/estimate endpoint and the
 * same pure calculator (src/billing/pricing-calculator.ts) the hosted
 * /pricing page's widget calls, always run at 0% markup here (no platform
 * fee exists in self-host; the player pays their own provider directly).
 * Only ever rendered when SettingsTab has already checked
 * settings.deploymentMode === "self-host" — see that file.
 */
export function PricingCalculatorCard() {
  const [gamesPerMonth, setGamesPerMonth] = useState(4);
  const [hoursPerGame, setHoursPerGame] = useState(4);
  const [imagesPerHour, setImagesPerHour] = useState(4);
  const [recapEnabled, setRecapEnabled] = useState(true);
  const [estimate, setEstimate] = useState<MonthEstimate | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    const params = new URLSearchParams({
      gamesPerMonth: String(gamesPerMonth),
      hoursPerGame: String(hoursPerGame),
      imagesPerHour: String(imagesPerHour),
      recapEnabled: String(recapEnabled),
    });
    getJson<MonthEstimate>(`/api/pricing/estimate?${params.toString()}`)
      .then((data) => { setEstimate(data); setError(""); })
      .catch((err) => setError((err as Error).message));
  }, [gamesPerMonth, hoursPerGame, imagesPerHour, recapEnabled]);

  return (
    <Section title="Your costs at your providers" defaultOpen>
      <p className="text-xs text-text-faint mb-3">
        An estimate of what your own OpenRouter/provider account would be billed for this much play. Self-hosting has no platform fee — this is provider cost only.
      </p>
      <div className="grid grid-cols-2 gap-3 mb-3">
        <label className="flex flex-col gap-1 text-xs text-text-muted">
          Games per month
          <input type="number" min={0} max={60} value={gamesPerMonth} onChange={(e) => setGamesPerMonth(Number(e.target.value))} className="rounded border border-ink-600 bg-surface-1 px-2 py-1 text-sm" />
        </label>
        <label className="flex flex-col gap-1 text-xs text-text-muted">
          Hours per game
          <input type="number" min={0} max={12} step={0.5} value={hoursPerGame} onChange={(e) => setHoursPerGame(Number(e.target.value))} className="rounded border border-ink-600 bg-surface-1 px-2 py-1 text-sm" />
        </label>
        <label className="flex flex-col gap-1 text-xs text-text-muted">
          Images per hour
          <input type="number" min={0} max={20} value={imagesPerHour} onChange={(e) => setImagesPerHour(Number(e.target.value))} className="rounded border border-ink-600 bg-surface-1 px-2 py-1 text-sm" />
        </label>
        <label className="flex items-center gap-2 text-xs text-text-muted mt-5">
          <input type="checkbox" checked={recapEnabled} onChange={(e) => setRecapEnabled(e.target.checked)} />
          Recap narration &amp; voice
        </label>
      </div>
      {error && <p className="text-xs text-ember-400">{error}</p>}
      {estimate && (
        <div className="border-t border-ink-700 pt-3">
          <div className="text-lg font-display text-gold-300">{formatUsd(estimate.totalOutlayMicros)} / month</div>
          <ul className="mt-2 grid gap-1 text-sm text-text-muted">
            {estimate.lines.map((line) => (
              <li key={line.label} className="flex justify-between">
                <span>{line.label}</span>
                <span>{formatUsd(line.providerCostMicros)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Section>
  );
}
