/**
 * Single typed source of truth and HTML renderer for the public English /features page.
 *
 * Provides a clear, truthful overview of what Scenekiln actually supports today:
 * distinguishing available core behaviour, optional provider-dependent features,
 * and features currently under development (coming soon).
 */

export type FeatureGroupId =
  | "at-the-table"
  | "campaign-memory"
  | "characters"
  | "deployment-modes"
  | "privacy-control";

export interface FeatureGroup {
  readonly id: FeatureGroupId;
  readonly title: string;
  readonly description: string;
}

export const FEATURE_GROUPS: readonly FeatureGroup[] = [
  {
    id: "at-the-table",
    title: "At the table",
    description: "Recording the game, and the second screen that shows where the party is.",
  },
  {
    id: "campaign-memory",
    title: "After the game",
    description: "Scenekiln pulls people and places out of the transcript so you can look them up next week.",
  },
  {
    id: "characters",
    title: "Your characters",
    description: "What decides how your party looks in the generated scenes.",
  },
  {
    id: "deployment-modes",
    title: "Where it runs",
    description: "Today you run Scenekiln yourself with Docker Compose. A hosted version is being built but is not open yet.",
  },
  {
    id: "privacy-control",
    title: "Privacy and control",
    description: "Who agreed to be recorded, what gets kept, and how to take your data out or delete it.",
  },
] as const;

export type FeatureAvailability = "available" | "provider-dependent" | "coming-soon";

export interface FeatureEvidence {
  readonly modules: readonly string[];
  readonly routes?: readonly string[];
  readonly tests: readonly string[];
}

export interface FeatureScreenshot {
  readonly src: string;
  readonly alt: string;
  readonly caption?: string;
  readonly width?: number;
  readonly height?: number;
}

export interface FeatureItem {
  readonly id: string;
  readonly group: FeatureGroupId;
  readonly title: string;
  readonly description: string;
  readonly availability: FeatureAvailability;
  readonly condition?: string;
  readonly evidence: FeatureEvidence;
  readonly screenshot?: FeatureScreenshot;
}

/**
 * All page copy, availability qualifications, screenshot references, and
 * regression-guard evidence markers for the Scenekiln features page.
 */
export const FEATURES: readonly FeatureItem[] = [
  // --- Group 1: At the table ---
  {
    id: "mic-recording",
    group: "at-the-table",
    title: "Recording at the table",
    description: "Put a laptop or phone on the table and press record. The browser sends the audio to the server in short chunks while you play.",
    availability: "available",
    condition: "A current browser that supports MediaRecorder, with microphone access allowed.",
    evidence: {
      modules: ["public-src/src/lib/recording-engine.ts", "src/session/recording-controller.ts"],
      routes: ["POST /api/campaigns/:campaignId/sessions/:id/chunks"],
      tests: ["public-src/src/lib/recording-engine-chunk-store.test.ts", "src/server/frontend-e2e.test.ts"],
    },
  },
  {
    id: "speaker-transcription",
    group: "at-the-table",
    title: "Speaker-labelled transcription",
    description: "Each chunk comes back as text with a speaker name on every line. A rollcall helps: each player records a short introduction so Scenekiln can tell the voices apart.",
    availability: "provider-dependent",
    condition: "An OpenRouter API key, a transcription model that labels speakers, and PAID_CALLS_ENABLED=true.",
    evidence: {
      modules: ["src/transcription/openrouter-diarized.ts", "public-src/src/components/session/RollcallDialog.tsx"],
      routes: [
        "GET /api/campaigns/:campaignId/sessions/:id/rollcall",
        "POST /api/campaigns/:campaignId/sessions/:id/rollcall/verify",
      ],
      tests: ["src/transcription/openrouter-diarized.test.ts", "public-src/src/components/session/RollcallDialog.test.tsx"],
    },
  },
  {
    id: "scene-images",
    group: "at-the-table",
    title: "Scene image generation",
    description: "A language model reads each chunk's transcript. When the party moves somewhere new or the action changes, an image model draws the scene.",
    availability: "provider-dependent",
    condition: "An OpenRouter API key and PAID_CALLS_ENABLED=true. Self-host ships with paid calls switched off.",
    evidence: {
      modules: ["src/pipelines/chunk/scene.stage.ts", "src/pipelines/chunk/image.stage.ts", "src/pipeline/chunk-processor.ts"],
      tests: ["src/pipeline/chunk-processor.test.ts", "src/pipelines/chunk/story.stage.test.ts"],
    },
    screenshot: {
      src: "/landing/scene-example.jpg",
      alt: "Generated scene: an adventurer in a torchlit cavern",
      caption: "Drawn from the transcript after the party entered a new location.",
    },
  },
  {
    id: "tv-display",
    group: "at-the-table",
    title: "TV screen",
    description: "Open the TV page on a second screen. It shows the latest scene, slowly panning and zooming. A small spinning d20 in the corner means a chunk is still being processed.",
    availability: "available",
    condition: "Any browser that can reach your Scenekiln server: a laptop plugged into the TV, or the TV's own browser.",
    evidence: {
      modules: ["public-src/src/lib/kenBurns.ts", "src/server/server.ts", "src/session/session-manager.ts"],
      routes: ["GET /tv", "GET /campaign/:campaignId/session/:sessionId/tv", "GET /api/campaigns/:campaignId/sessions/:id"],
      tests: ["src/server/server.test.ts", "src/server/tv-ui.test.ts", "src/session/session-manager.test.ts", "scripts/check-landing-layout.mjs"],
    },
    screenshot: {
      src: "/landing/hero.jpg",
      alt: "Scenekiln TV page showing a tavern scene on a television",
      caption: "The TV page during a game. The picture changes when the scene does.",
    },
  },
  {
    id: "pause-resume",
    group: "at-the-table",
    title: "Pause and resume",
    description: "Pause the recording for a pizza break or a long rules argument, then resume. It stays the same session.",
    availability: "available",
    evidence: {
      modules: ["public-src/src/components/session/TransportBar.tsx", "public-src/src/components/session/session-transport-logic.ts"],
      routes: [
        "POST /api/campaigns/:campaignId/session/recording/pause",
        "POST /api/campaigns/:campaignId/session/recording/resume",
      ],
      tests: ["public-src/src/components/session/session-transport-logic.test.ts"],
    },
  },
  {
    id: "offline-recovery",
    group: "at-the-table",
    title: "When the Wi-Fi drops",
    description: "Recorded chunks wait in the browser (IndexedDB). Scenekiln retries the upload after 5, 10, 20 and 40 seconds, then leaves a retry button.",
    availability: "available",
    evidence: {
      modules: ["public-src/src/lib/chunk-store.ts", "public-src/src/lib/recording-engine.ts", "public-src/src/components/session/session-transport-logic.ts"],
      routes: ["POST /api/campaigns/:campaignId/sessions/:id/chunks"],
      tests: ["public-src/src/lib/recording-engine-chunk-store.test.ts", "public-src/src/components/session/session-transport-logic.test.ts"],
    },
  },

  // --- Group 2: Your campaign remembers ---
  {
    id: "facts-graph",
    group: "campaign-memory",
    title: "Campaign graph",
    description: "After a session, Scenekiln adds the characters, places and factions from the transcript to a graph, with the links between them. You can edit any entry, and changes are tracked. It misses things, so expect to fill some gaps by hand.",
    availability: "available",
    condition: "Browsing and editing need nothing extra. Building the graph from a session needs an OpenRouter API key and PAID_CALLS_ENABLED=true.",
    evidence: {
      modules: ["src/facts/graph-manager.ts", "public-src/src/components/facts/FactGraphCanvas.tsx"],
      routes: ["GET /api/campaigns/:campaignId/graph"],
      tests: ["src/facts/graph-manager.test.ts", "public-src/src/components/facts/graph-layout.test.ts"],
    },
  },
  {
    id: "campaign-qa",
    group: "campaign-memory",
    title: "Ask about your campaign",
    description: "Ask who gave the party the map, and a language model answers from your campaign graph.",
    availability: "provider-dependent",
    condition: "An OpenRouter API key and PAID_CALLS_ENABLED=true.",
    evidence: {
      modules: ["src/facts/ask.ts", "public-src/src/components/facts/QaPanel.tsx"],
      routes: ["POST /api/campaigns/:campaignId/graph/ask"],
      tests: ["src/facts/ask.test.ts", "src/server/membership-gate.test.ts"],
    },
  },
  {
    id: "campaign-language",
    group: "campaign-memory",
    title: "Campaign language",
    description: "Set the language your group plays in. Transcription listens for that language, and answers about the campaign come back in it.",
    availability: "available",
    evidence: {
      modules: ["src/campaign/campaign-manager.ts", "src/facts/ask.ts"],
      routes: ["PUT /api/campaigns/:campaignId"],
      tests: ["src/campaign/campaign-manager.test.ts", "src/facts/ask.test.ts"],
    },
  },

  // --- Group 3: Your characters ---
  {
    id: "character-roster",
    group: "characters",
    title: "Party roster",
    description: "Each character gets a name, a short description of how they look, and the player who runs them. Scene images use this to draw the right people.",
    availability: "available",
    evidence: {
      modules: ["src/campaign/campaign-manager.ts", "public-src/src/components/settings/party/CharacterEditor.tsx"],
      routes: ["GET /api/campaigns/:campaignId", "POST /api/campaigns/:campaignId/characters", "PUT /api/campaigns/:campaignId/characters/:characterId"],
      tests: ["src/campaign/campaign-manager.test.ts", "public-src/src/components/settings/party/CharacterEditor.test.tsx"],
    },
  },
  {
    id: "reference-photos",
    group: "characters",
    title: "Reference photos",
    description: "Upload a photo or drawing per character so they look the same from scene to scene. Older references are kept if you want to switch back.",
    availability: "available",
    evidence: {
      modules: ["src/image/reference-set.ts", "public-src/src/components/settings/AppearanceRosterCard.tsx"],
      routes: [
        "POST /api/campaigns/:campaignId/characters/:characterId/reference",
        "GET /api/campaigns/:campaignId/characters/:characterId/references",
      ],
      tests: ["src/image/reference-set.test.ts", "public-src/src/components/settings/AppearanceRosterCard.test.ts"],
    },
  },
  {
    id: "style-presets",
    group: "characters",
    title: "Art style",
    description: "Pick an art style for the campaign: Cinematic, Dark Fantasy, Painted Fantasy, Ink & Watercolour, Comic Book, Anime or Storybook Ink. Or write your own style prompt.",
    availability: "available",
    evidence: {
      modules: ["src/image/style-presets.ts", "src/campaign/campaign-manager.ts"],
      routes: ["GET /api/style-presets", "PUT /api/campaigns/:campaignId"],
      tests: ["src/image/style-presets.test.ts", "src/campaign/campaign-manager.test.ts"],
    },
  },

  // --- Group 4: Two ways to run it ---
  {
    id: "self-host",
    group: "deployment-modes",
    title: "Self-host with Docker Compose",
    description: "Run it on your own computer or home server with your own OpenRouter key. By default your data is stored on that machine and is sent only to the model provider.",
    availability: "available",
    evidence: {
      modules: ["docker-compose.yml", "src/index.ts", "Dockerfile"],
      routes: ["GET /health"],
      tests: ["src/server/server.test.ts", "smoke_test.sh"],
    },
  },
  {
    id: "hosted-cloud",
    group: "deployment-modes",
    title: "Hosted version",
    description: "Sign in with email and pay from a prepaid balance instead of running a server. Until it opens, self-hosting is the only option.",
    availability: "coming-soon",
    condition: "In active development. Public sign-up is not open.",
    evidence: {
      modules: ["src/identity/identity.ts", "src/billing/ledger.ts"],
      routes: ["GET /api/account/export"],
      tests: ["src/identity/identity.test.ts", "src/billing/ledger.test.ts"],
    },
  },
  {
    id: "pricing-calculator",
    group: "deployment-modes",
    title: "Cost calculator",
    description: "Enter games per month, hours per game and images per hour to see the monthly provider cost, plus the platform fee in hosted mode.",
    availability: "provider-dependent",
    condition: "Self-host: in Settings, with no platform fee. Hosted (DEPLOYMENT_MODE=hosted): on the public /pricing page.",
    evidence: {
      modules: ["src/billing/pricing-calculator.ts", "src/billing/pricing-routes.ts", "src/billing/typical-game.ts", "src/costs/price-list.ts"],
      routes: ["GET /pricing", "GET /api/public/pricing", "GET /api/public/pricing/estimate", "GET /api/pricing/estimate"],
      tests: ["src/billing/pricing-calculator.test.ts", "src/billing/typical-game.test.ts", "src/billing/platform-billing-settings.test.ts", "src/server/pricing-routes.test.ts"],
    },
  },

  // --- Group 5: Privacy and control ---
  {
    id: "recording-consent",
    group: "privacy-control",
    title: "Consent before the first recording",
    description: "Before the first recording in a campaign, the GM has to confirm that everyone at the table agreed to be recorded. Scenekiln saves that confirmation.",
    availability: "available",
    evidence: {
      modules: ["public-src/src/components/session/ConsentDialog.tsx", "src/server/server.ts"],
      routes: ["GET /api/campaigns/:campaignId/consent", "POST /api/campaigns/:campaignId/consent"],
      tests: ["public-src/src/components/session/ConsentDialog.test.ts", "src/server/membership-gate.test.ts"],
    },
  },
  {
    id: "chunk-cleanup",
    group: "privacy-control",
    title: "Audio is deleted after processing",
    description: "Each audio chunk is deleted once it has been processed. Transcripts, scene notes and images are kept. Self-hosters can keep the audio with DELETE_AUDIO_AFTER_PROCESSING=false.",
    availability: "available",
    evidence: {
      modules: ["src/pipeline/chunk-processor.ts", "src/config.ts"],
      routes: ["POST /api/campaigns/:campaignId/sessions/:id/chunks"],
      tests: ["src/pipeline/chunk-processor.test.ts"],
    },
  },
  {
    id: "data-export-delete",
    group: "privacy-control",
    title: "Export and delete your data",
    description: "Download a campaign as one .gz archive at any time. Deleted sessions go to a trash, where you can restore them or remove them for good. On a hosted account, deleting the account deletes all your campaigns.",
    availability: "available",
    evidence: {
      modules: ["src/campaign/campaign-manager.ts", "src/server/server.ts", "public-src/src/components/settings/AccountPrivacyCard.tsx"],
      routes: ["GET /api/campaigns/:campaignId/export", "DELETE /api/campaigns/:campaignId/sessions/:id", "DELETE /api/account"],
      tests: ["src/server/e2e-offline.test.ts", "public-src/src/components/settings/AccountPrivacyCard.test.ts"],
    },
  },
] as const;

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function renderBadge(availability: FeatureAvailability): string {
  switch (availability) {
    case "available":
      return `<span class="badge badge-live">Available</span>`;
    case "provider-dependent":
      return `<span class="badge badge-provider">Provider-dependent</span>`;
    case "coming-soon":
      return `<span class="badge badge-soon">Coming soon</span>`;
  }
}

export interface RenderFeaturesOptions {
  readonly groups?: readonly FeatureGroup[];
  readonly features?: readonly FeatureItem[];
}

/**
 * Renders the full HTML document for the public /features page.
 * Strictly adheres to Scenekiln visual tokens, typography, and responsive constraints.
 */
export function renderFeaturesHtml(options?: RenderFeaturesOptions): string {
  const groups = options?.groups ?? FEATURE_GROUPS;
  const features = options?.features ?? FEATURES;

  const renderedGroups = groups
    .map((group) => {
      const groupFeatures = features.filter((f) => f.group === group.id);
      if (groupFeatures.length === 0) return "";

      const featureCards = groupFeatures
        .map((feature) => {
          const conditionHtml = feature.condition
            ? `<div class="feature-condition"><strong>Requirement:</strong> ${escapeHtml(feature.condition)}</div>`
            : "";

          const screenshotHtml = feature.screenshot
            ? `<figure class="feature-screenshot">
                <img src="${escapeHtml(feature.screenshot.src)}" alt="${escapeHtml(feature.screenshot.alt)}" loading="lazy" />
                ${feature.screenshot.caption ? `<figcaption>${escapeHtml(feature.screenshot.caption)}</figcaption>` : ""}
              </figure>`
            : "";

          return `        <article id="${escapeHtml(feature.id)}" class="feature-card">
          <div class="feature-card-header">
            <h3 class="feature-title">${escapeHtml(feature.title)}</h3>
            ${renderBadge(feature.availability)}
          </div>
          <p class="feature-desc">${escapeHtml(feature.description)}</p>
          ${conditionHtml}
          ${screenshotHtml}
        </article>`;
        })
        .join("\n");

      return `    <section id="${escapeHtml(group.id)}" class="feature-group-section">
      <div class="group-header">
        <h2>${escapeHtml(group.title)}</h2>
        <p class="group-desc">${escapeHtml(group.description)}</p>
      </div>
      <div class="features-grid">
${featureCards}
      </div>
    </section>`;
    })
    .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Features — Scenekiln</title>
<meta name="description" content="What Scenekiln does at the table and after the game, which parts need a paid model provider, and what is not built yet." />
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
  body {
    margin:0; background:var(--ink-950); color:var(--text-primary);
    font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;
    line-height:1.55;
    text-align:left;
  }
  a { color:inherit; }
  h1,h2,h3 { font-family:Georgia,"Times New Roman",serif; margin:0 0 0.4em; }
  .wrap { max-width:1240px; margin:0 auto; padding:0 32px; }
  header.top { border-bottom:1px solid var(--ink-700); }
  header.top .wrap { display:flex; align-items:center; justify-content:space-between; padding:18px 32px; }
  .wordmark { font-family:Georgia,serif; font-size:20px; letter-spacing:0.03em; color:var(--gold-400); text-decoration:none; }
  .nav-actions { display:flex; align-items:center; gap:16px; }
  .top-cta { display:inline-block; padding:8px 16px; border:1px solid var(--gold-600); border-radius:6px; text-decoration:none; font-size:14px; color:var(--text-primary); transition:background 0.15s ease; }
  .top-cta:hover { background:var(--ink-800); }
  .top-cta.active { background:var(--ink-800); border-color:var(--gold-500); color:var(--gold-400); }

  .intro { border-bottom:1px solid var(--ink-800); padding:48px 0 40px; }
  .kicker { text-transform:uppercase; letter-spacing:0.08em; font-size:12px; color:var(--gold-500); margin:0 0 10px; font-weight:600; }
  .intro h1 { font-size:clamp(30px, 3.8vw, 42px); line-height:1.16; color:var(--text-primary); margin:0 0 14px; }
  .intro-p { font-size:17px; color:var(--text-muted); max-width:780px; margin:0; line-height:1.5; }

  main.wrap { padding-top:44px; padding-bottom:64px; }
  .feature-group-section { margin-bottom:56px; }
  .group-header { margin-bottom:24px; border-bottom:1px solid var(--ink-800); padding-bottom:14px; }
  .group-header h2 { font-size:24px; color:var(--gold-400); margin:0 0 8px; }
  .group-desc { font-size:15px; color:var(--text-muted); margin:0; }

  .features-grid { display:grid; grid-template-columns:repeat(auto-fill, minmax(340px, 1fr)); gap:24px; align-items:start; }
  .feature-card {
    background:var(--ink-800); border:1px solid var(--ink-700); border-radius:10px; padding:24px;
    display:flex; flex-direction:column; justify-content:flex-start;
  }
  .feature-card-header { display:flex; align-items:flex-start; justify-content:space-between; gap:12px; margin-bottom:12px; }
  .feature-title { font-size:19px; color:var(--text-primary); margin:0; font-family:Georgia,serif; line-height:1.3; }
  
  .badge { display:inline-block; font-size:11px; letter-spacing:0.04em; text-transform:uppercase; padding:3px 8px; border-radius:20px; white-space:nowrap; flex-shrink:0; }
  .badge-live { background:rgba(79,157,105,0.18); color:#8fd6a6; }
  .badge-provider { background:rgba(217,185,104,0.18); color:var(--gold-400); }
  .badge-soon { background:rgba(181,80,46,0.18); color:#e0a081; }

  .feature-desc { font-size:14px; color:var(--text-muted); margin:0 0 12px; line-height:1.55; }
  .feature-condition {
    font-size:12px; color:var(--gold-300); background:rgba(26,20,13,0.6);
    border:1px solid var(--ink-700); border-radius:6px; padding:8px 12px; margin-bottom:14px; line-height:1.45;
  }
  .feature-condition strong { color:var(--gold-400); font-weight:600; }

  .feature-screenshot { margin:14px 0 0; border:1px solid var(--ink-700); border-radius:8px; overflow:hidden; background:var(--ink-900); }
  .feature-screenshot img { width:100%; height:auto; display:block; }
  .feature-screenshot figcaption { font-size:12px; color:var(--text-faint); padding:8px 12px; background:var(--ink-900); border-top:1px solid var(--ink-700); line-height:1.4; }

  footer { padding:32px 0 48px; color:var(--text-muted); font-size:13px; border-top:1px solid var(--ink-800); }
  footer a { color:var(--text-muted); text-decoration:underline; }
  footer a:hover { color:var(--text-primary); }

  @media (max-width:900px) {
    .features-grid { grid-template-columns:1fr; }
  }
  @media (max-width:560px) {
    .wrap { padding:0 16px; }
    header.top .wrap { padding:14px 16px; }
    .intro { padding:32px 0 28px; }
    .intro-p { font-size:15px; }
    main.wrap { padding-top:32px; padding-bottom:48px; }
    .feature-card { padding:18px; }
    .nav-actions { gap:8px; }
    .top-cta { padding:6px 10px; font-size:13px; }
  }
  @media (max-width:480px) {
    /* Inline-styled public pages don't go through Tailwind's phone
       tap-target floor (public-src/src/index.css) — apply the same
       44px minimum here directly. */
    .wordmark, .top-cta, footer a { display:inline-flex; align-items:center; min-height:44px; }
    footer a { min-width:44px; justify-content:center; }
  }
</style>
</head>
<body>
  <header class="top">
    <div class="wrap">
      <a class="wordmark" href="/">Scenekiln</a>
      <nav class="nav-actions" aria-label="Main navigation">
        <a class="top-cta active" href="/features" aria-current="page">Features</a>
        <a class="top-cta" href="/how-to-start" style="border-color:var(--ink-600);">How to start</a>
        <a class="top-cta" href="https://github.com/Shiftuia/scenekiln" style="border-color:var(--ink-600);">GitHub</a>
        <a class="top-cta" href="/app">Open the app</a>
      </nav>
    </div>
  </header>

  <div class="intro">
    <div class="wrap">
      <p class="kicker">Overview</p>
      <h1>What Scenekiln supports</h1>
      <p class="intro-p">What Scenekiln does today. Available works without extra setup. Provider-dependent needs what the card says, usually an OpenRouter key with paid calls turned on. Coming soon is not built yet.</p>
    </div>
  </div>

  <main class="wrap">
${renderedGroups}
  </main>

  <footer>
    <div class="wrap">
      The source code is public: read it, change it, run it on your own machine. Each release becomes Apache 2.0 two years after it ships. Until then it is under the Functional Source License (FSL-1.1-Apache-2.0), which does not allow selling it to others as a hosted service.
      · <a href="/features">Features</a> · <a href="/how-to-start">How to start</a> · <a href="/privacy">Privacy Policy</a> · <a href="/terms">Terms of Service</a>
    </div>
  </footer>
</body>
</html>`;
}
