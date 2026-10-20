import { Router, type Request, type Response } from "express";
import { renderFeaturesHtml } from "../features.js";
import { renderHowToStartHtml } from "../how-to-start.js";

export interface PageRouterDeps {
  getIsHosted: () => boolean;
}

function legalPage(title: string, bodyHtml: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title} — Scenekiln</title>
<style>
  body { margin:0; background:#14100b; color:#f1e6d2; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; line-height:1.6; }
  .wrap { max-width:760px; margin:0 auto; padding:40px 24px 80px; }
  a { color:#d9b968; }
  h1 { font-family:Georgia,serif; color:#d9b968; }
  h2 { font-family:Georgia,serif; color:#d9b968; font-size:19px; margin-top:2em; }
  .notice { background:#2a2118; border:1px solid #3a2e20; border-radius:8px; padding:16px 20px; margin:20px 0 36px; color:#e0a081; font-size:14px; }
  mark.todo { background:#d9b968; color:#14100b; border-radius:2px; padding:1px 3px; }
  ul { padding-left:22px; }
  li { margin-bottom:6px; }
</style>
</head>
<body>
  <div class="wrap">
    <p><a href="/">← Scenekiln</a></p>
    <h1>${title}</h1>
    <div class="notice">Draft for legal review — not yet reviewed by a lawyer. This describes what the system actually does as of this version; it is not a binding legal document until reviewed and published as such.</div>
    ${bodyHtml}
  </div>
</body>
</html>`;
}

export function createPagesRouter(deps: PageRouterDeps): Router {
  const router = Router();

  // GET /
  router.get("/", (_req: Request, res: Response) => {
    res.type("html").send(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Scenekiln: scene art on the TV, from what your table actually says</title>
<meta name="description" content="Scenekiln records a tabletop session, transcribes it, and renders a new image of the current scene on a TV when a model decides the scene has moved. Self-host it with your own OpenRouter key." />
<meta property="og:type" content="website" />
<meta property="og:title" content="Scenekiln: scene art on the TV, from what your table actually says" />
<meta property="og:description" content="Records the table, transcribes it in chunks, and puts a new picture on the TV when the scene changes. Self-hosted, your own OpenRouter key." />
<meta property="og:image" content="/landing/hero.jpg" />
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
  body {
    margin:0; background:var(--ink-950); color:var(--text-primary);
    font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;
    line-height:1.55;
  }
  a { color:inherit; }
  h1,h2,h3 { font-family:Georgia,"Times New Roman",serif; margin:0 0 0.4em; }
  .wrap { max-width:1240px; margin:0 auto; padding:0 32px; }
  header.top { border-bottom:1px solid var(--ink-700); }
  header.top .wrap { display:flex; align-items:center; justify-content:space-between; padding:18px 32px; }
  .wordmark { font-family:Georgia,serif; font-size:20px; letter-spacing:0.03em; color:var(--gold-400); text-decoration:none; }
  .top-cta { display:inline-block; padding:8px 16px; border:1px solid var(--gold-600); border-radius:6px; text-decoration:none; font-size:14px; color:var(--text-primary); }
  .top-cta:hover { background:var(--ink-800); }

  /* One grid, reused everywhere: a 6fr/10fr split (text side, media side) —
     the image is the product's main argument, so it gets the larger column
     (~62.5% vs the previous 47.5%, i.e. +31.6% wider). Hero and "What it
     does" both put text in column 1 and media in column 2 — never on top of
     each other, never as a background image. */
  .split-grid { display:grid; grid-template-columns:6fr 10fr; gap:24px 56px; align-items:start; }

  .hero { border-bottom:1px solid var(--ink-800); }
  .hero .wrap { padding-top:56px; padding-bottom:40px; }
  /* Single row only: hero-copy used to span 2 rows while hero-media only
     occupied row 1, so the grid grew a tall, invisible row 2 to fit the
     (taller) copy column — that's the "hole" under the image before the
     next section. align-items:center keeps the two columns' bottoms from
     looking uneven now that they're both confined to row 1. */
  .split-grid.hero-grid { align-items:center; }
  /* Narrower column means the headline needs a smaller max size to still
     wrap to 3 lines or fewer at 1440/1920 (was clamped to 52px). */
  .hero-copy h1 { font-size:clamp(28px, 3.6vw, 40px); line-height:1.16; color:var(--text-primary); margin-top:0; }
  .hero-copy p { font-size:17px; color:var(--gold-300); margin:0 0 22px; }
  .hero-actions a { display:inline-block; margin:6px 12px 6px 0; padding:13px 26px; border-radius:8px; text-decoration:none; font-size:16px; }
  .btn-primary { background:var(--gold-500); color:var(--ink-950); font-weight:600; }
  .btn-primary:hover { background:var(--gold-400); }
  .btn-secondary { border:1px solid var(--text-muted); color:var(--text-primary); }
  .btn-secondary:hover { background:var(--ink-800); }
  /* grid-column:2 is required, not decorative: with only grid-row set, CSS grid's
     auto-placement spec places definite-row items before fully-auto ones, so
     hero-media would claim column 1 (the narrow one) and push hero-copy into
     column 2 (the wide one) — exactly backwards from the intended layout. */
  .hero-media { grid-column:2; grid-row:1; border-radius:10px; overflow:hidden; border:1px solid var(--ink-700); }
  /* Same params as public-src/src/lib/kenBurns.ts COVER_DEFAULTS: zoom
     1.00→1.08, ~3% pan, alternate direction ping-pong, ease-in-out. Two
     images get different pan angles/durations so they never move in sync.
     transform-only (GPU), no top/left/width. */
  .hero-media img { width:100%; display:block; animation:kenBurnsA 24s ease-in-out infinite alternate; }

  section { padding:64px 0; border-bottom:1px solid var(--ink-800); }
  section:last-of-type { border-bottom:none; }
  section h2 { font-size:26px; color:var(--gold-400); margin-top:0; }
  section p { color:var(--text-muted); }

  /* "What it does": text spans both rows on the left; the media figure and
     the callout card stack in the right column below each other, so the
     right column simply starts lower than the left one (no overlap). */
  .feature-text { grid-row:1 / span 2; }
  .feature-media { grid-column:2; grid-row:1; margin:0; border-radius:10px; overflow:hidden; border:1px solid var(--ink-700); }
  .feature-media img { width:100%; display:block; animation:kenBurnsB 27s ease-in-out infinite alternate; }
  .feature-media figcaption { padding:10px 14px; font-size:13px; color:var(--text-faint); background:var(--ink-800); }
  .callout { grid-column:2; grid-row:2; background:var(--ink-800); border:1px solid var(--ink-700); border-radius:12px; padding:32px 40px; }
  .callout .kicker { text-transform:uppercase; letter-spacing:0.08em; font-size:12px; color:var(--gold-500); margin:0 0 10px; }
  .callout .lede { font-size:19px; color:var(--text-primary); margin:0; }

  @keyframes kenBurnsA { from { transform:translate(0%, 0%) scale(1.00); } to { transform:translate(-3%, -2%) scale(1.08); } }
  @keyframes kenBurnsB { from { transform:translate(0%, 0%) scale(1.00); } to { transform:translate(2%, 3%) scale(1.08); } }

  .modes { display:grid; grid-template-columns:1fr 1fr; gap:24px; margin-top:24px; align-items:start; }
  .mode-card { background:var(--ink-800); border:1px solid var(--ink-700); border-radius:10px; padding:28px; }
  .mode-card h3 { color:var(--text-primary); font-size:19px; }
  .mode-card ul { color:var(--text-muted); padding-left:20px; margin:12px 0; }
  .badge { display:inline-block; font-size:12px; letter-spacing:0.04em; text-transform:uppercase; padding:3px 9px; border-radius:20px; margin-bottom:10px; }
  .badge-live { background:rgba(79,157,105,0.18); color:#8fd6a6; }
  .badge-soon { background:rgba(181,80,46,0.18); color:#e0a081; }

  .privacy ul { color:var(--text-muted); padding-left:20px; }
  .privacy li { margin-bottom:8px; }

  .license-box { margin-top:24px; background:var(--ink-800); border:1px solid var(--ink-700); border-radius:10px; padding:20px 24px; color:var(--text-muted); }
  .license-box strong { color:var(--text-primary); }

  footer { padding:32px 0 48px; color:var(--text-muted); font-size:13px; }
  footer a { color:var(--text-muted); }

  /* Below ~900px every split grid folds into a single column: media moves
     under its text, in source order, with no row/column overrides left. */
  @media (max-width:900px) {
    .split-grid { grid-template-columns:1fr; }
    .hero-copy, .hero-media, .feature-text, .feature-media, .callout { grid-column:1; grid-row:auto; }
    .modes { grid-template-columns:1fr; }
  }
  @media (max-width:560px) {
    .hero .wrap { padding-top:36px; padding-bottom:36px; }
    .hero-copy p { font-size:15px; }
    section { padding:40px 0; }
  }
  @media (max-width:480px) {
    .wrap { padding-left:16px; padding-right:16px; }
    header.top .wrap { flex-wrap:wrap; gap:10px 0; padding-top:14px; padding-bottom:14px; }
    header.top .wrap > div { flex-wrap:wrap; gap:10px; }
    .top-cta { padding:8px 12px; font-size:13px; }
    .wordmark, .top-cta, footer a { display:inline-flex; align-items:center; min-height:44px; }
    footer a { min-width:44px; justify-content:center; }
  }
  @media (prefers-reduced-motion: reduce) {
    .hero-media img, .feature-media img { animation-name:none; }
  }
</style>
</head>
<body>
  <header class="top">
    <div class="wrap">
      <a class="wordmark" href="/">Scenekiln</a>
      <div style="display:flex;align-items:center;gap:16px;">
        <a class="top-cta" href="/features" style="border-color:var(--ink-600);">Features</a>
        ${deps.getIsHosted() ? `<a class="top-cta" href="/pricing" style="border-color:var(--ink-600);">Pricing</a>` : ""}
        <a class="top-cta" href="https://github.com/Shiftuia/scenekiln" style="border-color:var(--ink-600);">GitHub</a>
        <a class="top-cta" href="/app">Open the app</a>
      </div>
    </div>
  </header>

  <div class="hero">
    <div class="wrap split-grid hero-grid">
      <div class="hero-copy">
        <h1>The TV shows the room your players just walked into.</h1>
        <p>Scenekiln records the session, transcribes it in chunks, and hands each transcript to a model that decides whether the picture on screen is still the scene you are in. When it isn't, a new image renders, so you don't have to stop and describe the tavern a second time.</p>
        <div class="hero-actions">
          <a class="btn-primary" href="/app">Open the app</a>
          <a class="btn-secondary" href="#modes">See how it runs</a>
        </div>
      </div>
      <div class="hero-media">
        <img src="/landing/hero.jpg" alt="A generated scene image: an adventuring party standing before mountains" />
      </div>
    </div>
  </div>

  <section>
    <div class="wrap split-grid">
      <div class="feature-text">
        <h2>What it does</h2>
        <p>Any narrative tabletop game works; there is no ruleset built into it. Recording happens in the browser, on whatever device can open the admin page, so there's no microphone setup on the server. Audio goes up in chunks (ten minutes by default) and each one gets transcribed with speaker labels. A model then reads that transcript and decides whether the scene has moved enough to be worth a new picture. Most chunks come back as no, and the TV stays as it is; the reason it gave is written next to the chunk, so you can see what it decided and why. If a long time passes with no new image, it leans toward drawing one.</p>
      </div>
      <figure class="feature-media">
        <img src="/landing/scene-example.jpg" alt="A generated scene image from an actual session" />
        <figcaption>An image from an actual session, as it appeared on the TV.</figcaption>
      </figure>
      <div class="callout">
        <p class="kicker">After the session</p>
        <p class="lede">When a session ends, a second pass reads the analyses and pulls out the characters, places, items and events into a graph for the campaign. It is not live during play: it runs after you press stop, and you can ask it questions in plain language afterwards.</p>
      </div>
    </div>
  </section>

  <section id="modes">
    <div class="wrap">
      <h2>Two ways to run it</h2>
      <div class="modes">
        <div class="mode-card">
          <span class="badge badge-live">Available now</span>
          <h3>Self-host</h3>
          <p>Clone the repo and run <code>docker compose up</code>. You need Docker and an OpenRouter key of your own; image generation always goes through OpenRouter, and transcription and the LLM calls do too unless you point them at Groq instead. There is no login, because a self-hosted instance has exactly one owner: anyone who can reach the page can use it, so put it somewhere only your table can reach.</p>
        </div>
        <div class="mode-card mode-hosted">
          <span class="badge badge-soon">Not open yet</span>
          <h3>Hosted</h3>
          <p>An account with a balance instead of your own key. Half of it is in the code already (accounts, a billing ledger, email sign-in) and none of it is finished; there is no way to sign up and no server accepting one. Self-host is the only mode that works today.</p>
        </div>
      </div>
      <div class="license-box">
        <strong>License:</strong> source-available under the Functional Source License (FSL-1.1-Apache-2.0) — not OSI-approved open source. Free to self-host and modify for your own table; not for offering as a hosted service to others. Each released version converts to Apache License 2.0 two years after release.
      </div>
    </div>
  </section>

  <section class="privacy">
    <div class="wrap">
      <h2>About the voice recording</h2>
      <ul>
        <li>This records everyone at the table, not just you. The browser uploads the audio to the server in chunks while you play.</li>
        <li>Each chunk's audio file is deleted as soon as its transcription comes back. That is the default; a self-hoster can turn the deletion off to debug, and then the audio stays.</li>
        <li>What does stay: the transcript, the scene analysis, and every image that was generated. Those are kept until you delete them.</li>
        <li>Asking the table whether they're fine being recorded is your job. Before the first recording in a campaign the app makes you confirm in a dialog that everyone agreed, and logs that confirmation; it has no way to check whether it's true.</li>
      </ul>
    </div>
  </section>

  <footer>
    <div class="wrap">
      Source-available under the Functional Source License (FSL-1.1-Apache-2.0) — free to self-host and modify for your own table, not for offering as a hosted service to others. Each version becomes Apache 2.0 two years after release.
      · <a href="/features">Features</a> · ${deps.getIsHosted() ? `<a href="/pricing">Pricing</a> · ` : ""}<a href="/how-to-start">How to start</a> · <a href="/privacy">Privacy Policy</a> · <a href="/terms">Terms of Service</a>
    </div>
  </footer>
</body>
</html>`);
  });

  // GET /features
  router.get("/features", (_req: Request, res: Response) => {
    res.type("html").send(renderFeaturesHtml());
  });

  // GET /how-to-start
  router.get("/how-to-start", (_req: Request, res: Response) => {
    res.type("html").send(renderHowToStartHtml());
  });

  // GET /privacy
  router.get("/privacy", (_req: Request, res: Response) => {
    res.type("html").send(
      legalPage(
        "Privacy Policy",
        `
    <h2>Who we are</h2>
    <p>Database controller: the operator <mark class="todo">full legal name/business details — fill in before publishing</mark>, operating Scenekiln's hosted instance. Contact: <mark class="todo">add a real contact address before publishing — see "Contact" below</mark>.</p>
    <h2>What we collect</h2>
    <ul>
      <li>Session audio, temporarily, while a chunk is being transcribed. Deleted right after transcription succeeds by default (<code>DELETE_AUDIO_AFTER_PROCESSING</code>); self-hosters can opt out of this deletion.</li>
      <li>Transcripts, scene analysis, and generated images from the session — kept until the retention period below, or until you delete them.</li>
      <li>Account email and campaign membership, for hosted accounts.</li>
      <li>Billing ledger entries (amounts, reasons, timestamps) for hosted accounts — kept even after account deletion for financial record-keeping (see "Deleting your account").</li>
      <li>A record of who confirmed recording consent for a campaign, and when, and against which version of this policy's consent text.</li>
    </ul>
    <h2>Is providing this data mandatory, and what happens if you don't</h2>
    <p>Creating a hosted account requires an email address; without it, you cannot sign up or use the hosted service. Recording a session requires the recording-consent confirmation described below; without it, the server refuses to start a session (self-host and hosted alike). Everything else — campaign names, character sheets — is optional and only affects what the app can show you.</p>
    <h2>Who we send it to</h2>
    <p>Audio and transcripts are sent to OpenRouter and/or Groq (whichever provider is configured) for transcription, scene analysis, and image/narration generation, which in turn route to their underlying model providers (at the time of writing: Microsoft for speech-to-text, and Google/ByteDance/xAI for LLM, image, and text-to-speech calls, depending on configuration). We have not audited or listed a formal subprocessor agreement with these providers — see the launch-readiness report for what's still open here.</p>
    <h2>Where it's stored</h2>
    <p><mark class="todo">Depends on deployment: self-hosted instances store data on the operator's own machine. For the hosted instance, fill in the actual server/object-storage region here before publishing.</mark></p>
    <h2>How long we keep things</h2>
    <ul>
      <li>Raw session audio: deleted after processing (self-host default; configurable).</li>
      <li>Recap narration audio (the TTS-generated session summary): kept forever by default, or deleted automatically after <code>RECAP_AUDIO_RETENTION_DAYS</code> days if the operator sets that value.</li>
      <li>Transcripts: deleted automatically after <code>TRANSCRIPT_RETENTION_DAYS</code> days (default 365) — only the transcript text is removed, not the scene image or the facts already extracted from it. An operator can set this to 0 to keep transcripts indefinitely.</li>
      <li>Scene images and the fact graph: kept indefinitely today. No automatic retention policy exists yet for these.</li>
    </ul>
    <h2>Your rights</h2>
    <ul>
      <li>Access and export: request a machine-readable export of your account (email, campaign memberships, billing history, consent records) via the account settings page.</li>
      <li>Correction: if any of the data above is inaccurate, request a correction the same way you'd request an export — via the account settings page or the contact address below.</li>
      <li>Deletion: request account deletion via the account settings page. Your email is removed, your owned campaigns and their media are deleted, and your billing ledger entries are retained in anonymized form (see "Deleting your account").</li>
      <li>Data portability: campaign owners can export a full campaign (excluding raw audio, which is already deleted) at any time, with or without deleting the account.</li>
    </ul>
    <h2>Recording consent</h2>
    <p>The person starting a recording confirms, before the first recording in a campaign, that everyone at the table has consented to being recorded. This app does not verify that consent independently — it is the host's responsibility, and the confirmation (who, when, which policy version) is logged.</p>
    <h2>Product analytics</h2>
    <p>On the hosted instance, with your explicit opt-in only, we use <a href="https://posthog.com" target="_blank" rel="noreferrer">PostHog</a> (EU region) to understand which features are used — clicks, page navigation, and session replays. All text and all form inputs are masked in replays before they ever leave your browser; your campaign content (transcripts, session notes, entity cards, and knowledge Q&amp;A answers) is additionally excluded from capture entirely. Event data never includes names, transcript text, questions, campaign/character names, or your email — you are identified only by a one-way hash of your account id. Events are kept for 1 year, session replays for 1 month. Nothing is sent to PostHog before you answer the consent question, and declining or withdrawing consent (Settings → Privacy) stops it immediately. Self-hosted instances never load this code and never contact PostHog, regardless of this setting.</p>
    <h2>Deleting your account</h2>
    <p>Deleting your account anonymizes your account row (email cleared) and deletes your owned campaigns and their media. Billing ledger rows referencing your account are kept — not linked to your identity in any user-facing way — because financial records are a legal retention requirement independent of this policy.</p>
    <h2>Contact</h2>
    <p><mark class="todo">Add a real contact address before publishing.</mark></p>
    `,
      ),
    );
  });

  // GET /terms
  router.get("/terms", (_req: Request, res: Response) => {
    res.type("html").send(
      legalPage(
        "Terms of Service",
        `
    <h2>What this service is</h2>
    <p>Scenekiln records tabletop game sessions, transcribes them, and generates scene images and a narrated recap. It is offered self-hosted (you run it, you hold the API keys and the data) or, where enabled, as a hosted service with a prepaid balance.</p>
    <h2>Who is responsible for consent at the table</h2>
    <p>The person who starts a recording is responsible for getting the consent of everyone present before recording. Scenekiln logs a confirmation of this per campaign but does not and cannot verify it independently.</p>
    <h2>Age requirement</h2>
    <p><mark class="todo">This needs a real minimum age decided by the operator with legal input — the product involves AI-generated imagery and recording third parties, which likely rules out a 13+ or 16+ threshold. Placeholder: 18+.</mark></p>
    <h2>Acceptable use</h2>
    <p><mark class="todo">List prohibited content/uses here — the actual moderation behavior today is: image prompts are sanitized before generation, and the underlying image provider applies its own content moderation and can reject a request. There is no user-facing content policy or enforcement beyond that yet.</mark></p>
    <h2>Balance and payments</h2>
    <p><mark class="todo">Hosted-mode balance top-ups, refund policy, and chargebacks are not implemented in the product yet — this section is a placeholder until that exists.</mark></p>
    <h2>No warranty</h2>
    <p>The service is provided as-is. <mark class="todo">Standard disclaimer language to be added by a lawyer.</mark></p>
    <h2>Changes to these terms</h2>
    <p><mark class="todo">Describe how changes are communicated once this is finalized.</mark></p>
    `,
      ),
    );
  });

  return router;
}
