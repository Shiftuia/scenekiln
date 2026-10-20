/**
 * Configuration and rendering for the public English /how-to-start scaffold page.
 *
 * This page serves as a tutorial scaffold outlining setup instructions for running
 * Scenekiln at the table. Full tutorial text will be authored once the UI stabilises.
 */

export interface HowToStartSection {
  id: string;
  order: number;
  title: string;
  description: string;
  completed: boolean;
}

/**
 * Single source of truth for the tutorial sections, their ordering, descriptions,
 * and completion state.
 */
export const HOW_TO_START_SECTIONS: readonly HowToStartSection[] = [
  {
    id: "what-you-need",
    order: 1,
    title: "What you need",
    description:
      "A laptop or phone with a microphone and a current browser, near the table. To run Scenekiln yourself, also Docker Compose and an OpenRouter API key.",
    completed: false,
  },
  {
    id: "create-campaign",
    order: 2,
    title: "Create a campaign",
    description:
      "Name the campaign, pick the language you play in and an art style. A group photo of the party is optional.",
    completed: false,
  },
  {
    id: "add-characters",
    order: 3,
    title: "Add characters",
    description:
      "Add each character with a name and a short description of how they look. A reference photo keeps them looking the same from scene to scene.",
    completed: false,
  },
  {
    id: "before-the-game",
    order: 4,
    title: "Before the game",
    description:
      "Ask everyone at the table if they agree to be recorded, then confirm it in Scenekiln. Once per campaign is enough.",
    completed: false,
  },
  {
    id: "during-the-game",
    order: 5,
    title: "During the game",
    description:
      "Start recording, open the TV page on a second screen, and pause when the table takes a break. Also covers what happens if the Wi-Fi drops.",
    completed: false,
  },
  {
    id: "after-the-game",
    order: 6,
    title: "After the game",
    description:
      "Look through the campaign graph, ask questions about earlier sessions, and play back the session recap.",
    completed: false,
  },
  {
    id: "costs",
    order: 7,
    title: "Costs",
    description:
      "If you run it yourself, OpenRouter bills your own key, and the calculator in Settings estimates the monthly cost. The hosted version will charge a prepaid balance instead.",
    completed: false,
  },
  {
    id: "privacy",
    order: 8,
    title: "Privacy",
    description:
      "What Scenekiln keeps, what it deletes (audio goes once processed), and how to export or delete a campaign.",
    completed: false,
  },
] as const;

/**
 * Determines whether the tutorial page is still a scaffold.
 * The page is considered a scaffold if ANY section is not marked completed.
 */
export function isHowToStartScaffold(
  sections: readonly { completed: boolean }[] = HOW_TO_START_SECTIONS,
): boolean {
  return sections.some((s) => !s.completed);
}

/**
 * Flag indicating whether the production configuration is currently a scaffold.
 */
export const IS_HOW_TO_START_SCAFFOLD = isHowToStartScaffold(HOW_TO_START_SECTIONS);

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

export interface RenderHowToStartOptions {
  sections?: readonly HowToStartSection[];
  isScaffold?: boolean;
}

/**
 * Renders the full HTML document for the /how-to-start page.
 * Matches existing landing page typography, colours, header, footer, and styling tokens.
 */
export function renderHowToStartHtml(options?: RenderHowToStartOptions): string {
  const sections = options?.sections ?? HOW_TO_START_SECTIONS;
  const scaffold = options?.isScaffold ?? isHowToStartScaffold(sections);

  const robotsMeta = scaffold
    ? `<meta name="robots" content="noindex" />`
    : `<meta name="robots" content="index, follow" />`;

  const renderedSections = sections
    .map(
      (section, index) => `        <section id="${escapeHtml(section.id)}" class="guide-card">
          <div class="guide-card-header">
            <span class="step-num">${String(index + 1).padStart(2, "0")}</span>
            ${
              section.completed
                ? `<span class="badge badge-live">Available</span>`
                : `<span class="badge badge-soon">Coming soon</span>`
            }
          </div>
          <h2>${escapeHtml(section.title)}</h2>
          <p>${escapeHtml(section.description)}</p>
        </section>`,
    )
    .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>How to start — Scenekiln</title>
<meta name="description" content="Setting up Scenekiln for your table: what you need, creating a campaign and characters, recording a game, and what happens to the data." />
${robotsMeta}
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
  .top-cta { display:inline-block; padding:8px 16px; border:1px solid var(--gold-600); border-radius:6px; text-decoration:none; font-size:14px; color:var(--text-primary); }
  .top-cta:hover { background:var(--ink-800); }

  .intro { border-bottom:1px solid var(--ink-800); padding:48px 0 40px; }
  .kicker { text-transform:uppercase; letter-spacing:0.08em; font-size:12px; color:var(--gold-500); margin:0 0 10px; font-weight:600; }
  .intro h1 { font-size:clamp(30px, 3.8vw, 42px); line-height:1.16; color:var(--text-primary); margin:0 0 14px; }
  .intro-p { font-size:17px; color:var(--text-muted); max-width:760px; margin:0; line-height:1.5; }

  main.wrap { padding-top:44px; padding-bottom:64px; }
  .sections-grid { display:grid; grid-template-columns:repeat(auto-fill, minmax(320px, 1fr)); gap:24px; }
  .guide-card {
    background:var(--ink-800); border:1px solid var(--ink-700); border-radius:10px; padding:28px;
    display:flex; flex-direction:column; justify-content:flex-start;
  }
  .guide-card-header { display:flex; align-items:center; justify-content:space-between; margin-bottom:16px; }
  .step-num { font-family:Georgia,serif; font-size:15px; color:var(--gold-500); font-weight:600; }
  .badge { display:inline-block; font-size:12px; letter-spacing:0.04em; text-transform:uppercase; padding:3px 9px; border-radius:20px; }
  .badge-live { background:rgba(79,157,105,0.18); color:#8fd6a6; }
  .badge-soon { background:rgba(181,80,46,0.18); color:#e0a081; }

  .guide-card h2 { font-size:20px; color:var(--gold-400); margin:0 0 10px; }
  .guide-card p { font-size:15px; color:var(--text-muted); margin:0; line-height:1.55; }

  footer { padding:32px 0 48px; color:var(--text-muted); font-size:13px; border-top:1px solid var(--ink-800); }
  footer a { color:var(--text-muted); }

  @media (max-width:900px) {
    .sections-grid { grid-template-columns:1fr; }
  }
  @media (max-width:560px) {
    .wrap { padding:0 16px; }
    header.top .wrap { padding:14px 16px; }
    .intro { padding:32px 0 28px; }
    .intro-p { font-size:15px; }
    main.wrap { padding-top:32px; padding-bottom:48px; }
    .guide-card { padding:20px; }
  }
  @media (max-width:480px) {
    .wordmark, .top-cta, footer a { display:inline-flex; align-items:center; min-height:44px; }
    footer a { min-width:44px; justify-content:center; }
  }
</style>
</head>
<body>
  <header class="top">
    <div class="wrap">
      <a class="wordmark" href="/">Scenekiln</a>
      <div style="display:flex;align-items:center;gap:16px;">
        <a class="top-cta" href="/features" style="border-color:var(--ink-600);">Features</a>
        <a class="top-cta" href="https://github.com/Shiftuia/scenekiln" style="border-color:var(--ink-600);">GitHub</a>
        <a class="top-cta" href="/app">Open the app</a>
      </div>
    </div>
  </header>

  <div class="intro">
    <div class="wrap">
      <p class="kicker">Guide</p>
      <h1>How to start</h1>
      <p class="intro-p">From an empty install to your first recorded game. For now each step is a short outline; the full instructions come once the interface stops changing.</p>
    </div>
  </div>

  <main class="wrap">
    <div class="sections-grid">
${renderedSections}
    </div>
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
