import type { PlatformBillingRates } from "./platform-billing-settings.js";
import type { TypicalGameEstimate } from "./typical-game.js";

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;");
}

function formatUsd(micros: number): string {
  return `$${(micros / 1_000_000).toFixed(2)}`;
}

export interface PricingPageData {
  rates: PlatformBillingRates;
  typical: TypicalGameEstimate;
  priceList: { imagePerImageMicros: number; transcriptionPerHourMicros: number; ttsPerMinuteMicros: number };
}

/**
 * Renders the hosted-only /pricing page. Hand-authored HTML + vanilla JS,
 * matching the existing landing/how-to-start/features page convention
 * (these are plain server-rendered pages, not part of the React /app
 * bundle) — same dark theme tokens as how-to-start.ts. The calculator
 * widget never re-implements pricing math client-side: every recompute is
 * a fetch to GET /api/public/pricing/estimate, which calls the one real
 * calculator (billing/pricing-calculator.ts) server-side — see that
 * module's own doc comment for why this is "one calculator" despite two
 * different front-end technologies rendering it.
 */
export function renderPricingHtml(data: PricingPageData): string {
  const typicalTotalUsd = formatUsd(Math.ceil((data.typical.providerCostMicros * (100 + data.rates.markupPercent)) / 100));
  const typicalLabel =
    data.typical.source === "measured"
      ? `Based on ${data.typical.sampleSize} completed sessions.`
      : "Estimate. There are not enough finished sessions yet to measure a real average.";

  const breakdownRows = data.typical.breakdown
    .map((line) => `<li><span>${escapeHtml(line.label)}</span><span>${formatUsd(Math.ceil((line.providerCostMicros * (100 + data.rates.markupPercent)) / 100))}</span></li>`)
    .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Pricing — Scenekiln</title>
<meta name="description" content="What a game of Scenekiln costs on the hosted version, a calculator for your own group, and the price of each feature." />
<meta name="robots" content="index, follow" />
<link rel="icon" href="/favicon.svg" type="image/svg+xml" />
<link rel="icon" href="/favicon.ico" sizes="any" />
<link rel="apple-touch-icon" href="/apple-touch-icon.png" />
<style>
  :root {
    --ink-950:#0d0906; --ink-900:#14100b; --ink-800:#1d1710; --ink-700:#2a2118; --ink-600:#3a2e20;
    --gold-300:#ecd9a0; --gold-400:#d9b968; --gold-500:#c9a24b; --gold-600:#a8813a;
    --ember-400:#d0713f; --ember-500:#b5502e;
    --text-primary:#f1e6d2; --text-muted:#b9a98c; --text-faint:#7d715c;
  }
  * { box-sizing:border-box; }
  html { color-scheme:dark; }
  body { margin:0; background:var(--ink-950); color:var(--text-primary); font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; line-height:1.55; text-align:left; }
  a { color:inherit; }
  h1,h2,h3 { font-family:Georgia,"Times New Roman",serif; margin:0 0 0.4em; }
  .wrap { max-width:1240px; margin:0 auto; padding:0 32px; }
  header.top { border-bottom:1px solid var(--ink-700); }
  header.top .wrap { display:flex; align-items:center; justify-content:space-between; padding:18px 32px; }
  .wordmark { font-family:Georgia,serif; font-size:20px; letter-spacing:0.03em; color:var(--gold-400); text-decoration:none; }
  .top-cta { display:inline-block; padding:8px 16px; border:1px solid var(--gold-600); border-radius:6px; text-decoration:none; font-size:14px; color:var(--text-primary); }
  .top-cta:hover { background:var(--ink-800); }

  .intro { border-bottom:1px solid var(--ink-800); padding:48px 0 40px; }
  .kicker { text-transform:uppercase; letter-spacing:0.08em; font-size:12px; color:var(--gold-500); margin:0 0 10px; font-weight:600; }
  .intro h1 { font-size:clamp(30px, 3.8vw, 42px); line-height:1.16; color:var(--text-primary); margin:0 0 14px; }
  .intro-p { font-size:17px; color:var(--text-muted); max-width:760px; margin:0 0 8px; line-height:1.5; }

  main.wrap { padding-top:44px; padding-bottom:64px; }
  section.block { margin-bottom:48px; }
  section.block h2 { font-size:22px; color:var(--gold-400); margin-bottom:14px; }

  .typical-card { background:var(--ink-800); border:1px solid var(--ink-700); border-radius:10px; padding:28px; }
  .typical-card .headline { font-family:Georgia,serif; font-size:32px; color:var(--gold-300); margin:0 0 6px; }
  .typical-card .caption { font-size:13px; color:var(--text-faint); margin:0 0 16px; }
  .typical-card ul { list-style:none; margin:0; padding:0; display:grid; gap:6px; }
  .typical-card li { display:flex; justify-content:space-between; font-size:14px; color:var(--text-muted); border-top:1px solid var(--ink-700); padding-top:6px; }

  .calc-card { background:var(--ink-800); border:1px solid var(--ink-700); border-radius:10px; padding:28px; display:grid; gap:20px; grid-template-columns:1fr 1fr; }
  @media (max-width:760px) { .calc-card { grid-template-columns:1fr; } }
  .calc-field { display:flex; flex-direction:column; gap:4px; font-size:13px; color:var(--text-muted); }
  .calc-field input[type="number"] { background:var(--ink-900); border:1px solid var(--ink-600); border-radius:6px; padding:8px 10px; color:var(--text-primary); font-size:14px; }
  .calc-toggles { display:flex; gap:16px; align-items:center; flex-wrap:wrap; font-size:13px; color:var(--text-muted); }
  .calc-result { grid-column:1/-1; border-top:1px solid var(--ink-700); padding-top:16px; }
  .calc-result .total { font-family:Georgia,serif; font-size:26px; color:var(--gold-300); }
  .calc-result ul { list-style:none; margin:8px 0 0; padding:0; font-size:14px; color:var(--text-muted); display:grid; gap:4px; }
  .calc-result li { display:flex; justify-content:space-between; }

  table.price-table { width:100%; border-collapse:collapse; font-size:14px; }
  table.price-table th, table.price-table td { text-align:left; padding:10px 0; border-bottom:1px solid var(--ink-700); color:var(--text-muted); }
  table.price-table th { color:var(--gold-500); font-weight:600; }

  .balance-list { list-style:none; margin:0; padding:0; display:grid; gap:10px; font-size:15px; color:var(--text-muted); }
  .balance-list li::before { content:"— "; color:var(--gold-500); }

  .selfhost-note { background:var(--ink-800); border:1px solid var(--ink-700); border-radius:10px; padding:24px; font-size:15px; color:var(--text-muted); }
  .selfhost-note a { color:var(--gold-400); }

  footer { padding:32px 0 48px; color:var(--text-muted); font-size:13px; border-top:1px solid var(--ink-800); }
  footer a { color:var(--text-muted); }

  @media (max-width:560px) {
    .wrap { padding:0 16px; }
    header.top .wrap { padding:14px 16px; }
    .intro { padding:32px 0 28px; }
    .intro-p { font-size:15px; }
    main.wrap { padding-top:32px; padding-bottom:48px; }
  }
</style>
</head>
<body>
  <header class="top">
    <div class="wrap">
      <a class="wordmark" href="/">Scenekiln</a>
      <div style="display:flex;align-items:center;gap:16px;">
        <a class="top-cta" href="/features" style="border-color:var(--ink-600);">Features</a>
        <a class="top-cta" href="/how-to-start" style="border-color:var(--ink-600);">How to start</a>
        <a class="top-cta" href="/app">Open the app</a>
      </div>
    </div>
  </header>

  <div class="intro">
    <div class="wrap">
      <p class="kicker">Pricing</p>
      <h1>You pay for what your games use</h1>
      <p class="intro-p">There is no subscription. You keep a prepaid balance, and each session is charged what its model calls actually cost: transcription, scene analysis, images and the recap. The price of each feature is listed below.</p>
    </div>
  </div>

  <main class="wrap">
    <section class="block">
      <h2>Typical game</h2>
      <div class="typical-card">
        <p class="headline">≈ ${typicalTotalUsd}</p>
        <p class="caption">${escapeHtml(typicalLabel)}</p>
        <ul>
${breakdownRows}
        </ul>
      </div>
    </section>

    <section class="block">
      <h2>Calculator</h2>
      <div class="calc-card" id="calc-root" data-markup="${data.rates.markupPercent}" data-byo-fee="${data.rates.byoFeePercent}">
        <label class="calc-field">Games per month
          <input type="number" id="calc-games" min="0" max="60" step="1" value="4" />
        </label>
        <label class="calc-field">Hours per game
          <input type="number" id="calc-hours" min="0" max="12" step="0.5" value="4" />
        </label>
        <label class="calc-field">Images per hour
          <input type="number" id="calc-images" min="0" max="20" step="1" value="4" />
        </label>
        <div class="calc-toggles">
          <label><input type="checkbox" id="calc-recap" checked /> Recap narration &amp; voice</label>
          <label><input type="checkbox" id="calc-byo" /> Using my own OpenRouter key (BYO)</label>
        </div>
        <div class="calc-result" id="calc-result">
          <div class="total" id="calc-total">—</div>
          <ul id="calc-breakdown"></ul>
        </div>
      </div>
    </section>

    <section class="block">
      <h2>Price by feature</h2>
      <table class="price-table">
        <thead><tr><th>Feature</th><th>Price</th></tr></thead>
        <tbody>
          <tr><td>Scene image</td><td>${formatUsd(data.priceList.imagePerImageMicros)} / image</td></tr>
          <tr><td>Transcription</td><td>${formatUsd(data.priceList.transcriptionPerHourMicros)} / hour of audio</td></tr>
          <tr><td>Recap voice</td><td>${formatUsd(data.priceList.ttsPerMinuteMicros)} / minute of narration</td></tr>
        </tbody>
      </table>
    </section>

    <section class="block">
      <h2>How the balance works</h2>
      <ul class="balance-list">
        <li>Money you add to your balance has no expiry date. Promotional credit can have one.</li>
        <li>Before each paid call, Scenekiln holds back a fixed amount ($0.10 unless the operator changes it). When the call finishes you are charged what the provider billed, and the rest goes back to your balance.</li>
        <li>Every charge is recorded as a separate entry on your account.</li>
        <li>If a call fails before the provider bills it, you are not charged. If the provider still bills a failed call, that amount is charged.</li>
      </ul>
    </section>

    <section class="block">
      <div class="selfhost-note">
        You can also run Scenekiln on your own machine. The code is public, you use your own OpenRouter key, and there is no platform fee. See <a href="/how-to-start">how to start</a>.
      </div>
    </section>
  </main>

  <footer>
    <div class="wrap">
      The source code is public: read it, change it, run it on your own machine. Each release becomes Apache 2.0 two years after it ships. Until then it is under the Functional Source License (FSL-1.1-Apache-2.0), which does not allow selling it to others as a hosted service.
      · <a href="/features">Features</a> · <a href="/how-to-start">How to start</a> · <a href="/privacy">Privacy Policy</a> · <a href="/terms">Terms of Service</a>
    </div>
  </footer>

  <script>
(function () {
  var root = document.getElementById("calc-root");
  var gamesEl = document.getElementById("calc-games");
  var hoursEl = document.getElementById("calc-hours");
  var imagesEl = document.getElementById("calc-images");
  var recapEl = document.getElementById("calc-recap");
  var byoEl = document.getElementById("calc-byo");
  var totalEl = document.getElementById("calc-total");
  var breakdownEl = document.getElementById("calc-breakdown");

  function fmt(micros) { return "$" + (micros / 1000000).toFixed(2); }

  function recompute() {
    var params = new URLSearchParams({
      gamesPerMonth: gamesEl.value || "0",
      hoursPerGame: hoursEl.value || "0",
      imagesPerHour: imagesEl.value || "0",
      recapEnabled: recapEl.checked ? "true" : "false",
      mode: byoEl.checked ? "byo" : "platform",
    });
    fetch("/api/public/pricing/estimate?" + params.toString())
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (!data || data.ok === false) { totalEl.textContent = "—"; breakdownEl.innerHTML = ""; return; }
        totalEl.textContent = fmt(data.totalOutlayMicros) + " / month (" + fmt(data.providerCostMicros) + " provider cost + " + fmt(data.platformFeeMicros) + " platform fee)";
        breakdownEl.innerHTML = data.lines.map(function (line) {
          return "<li><span>" + line.label + "</span><span>" + fmt(line.providerCostMicros) + "</span></li>";
        }).join("");
      })
      .catch(function () { totalEl.textContent = "Could not reach the pricing service."; });
  }

  [gamesEl, hoursEl, imagesEl, recapEl, byoEl].forEach(function (el) { el.addEventListener("input", recompute); });
  recompute();
})();
  </script>
</body>
</html>`;
}
