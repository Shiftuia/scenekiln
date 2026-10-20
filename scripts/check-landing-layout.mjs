// Automated geometry check for the Scenekiln landing page, run against a
// live URL with a headless Chromium via Playwright. Fails (exit 1) if any
// text sits on an image, any two top-level blocks overlap, section
// headings don't share a left edge, or the page scrolls horizontally.
import { chromium } from 'playwright';
import { writeFileSync, readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));

const URL = process.argv[2] || 'http://localhost:9004/';
const OUT_DIR = process.argv[3] || '/tmp/landing-check';

const sizes = [
  { name: '1920x1080', width: 1920, height: 1080 },
  { name: '1440x900', width: 1440, height: 900 },
  { name: '375x812', width: 375, height: 812 },
];

function inPageCheck() {
  function rectsOverlap(a, b) {
    return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
  }
  const issues = [];
  const imgs = Array.from(document.querySelectorAll('img'));
  const textEls = Array.from(document.querySelectorAll('h1, h2, h3, p, li, figcaption, a.btn-primary, a.btn-secondary'));
  for (const t of textEls) {
    const tr = t.getBoundingClientRect();
    if (tr.width === 0 || tr.height === 0) continue;
    for (const im of imgs) {
      const ir = im.getBoundingClientRect();
      if (ir.width === 0 || ir.height === 0) continue;
      if (t.tagName.toLowerCase() === 'figcaption' && t.closest('figure') === im.closest('figure')) continue;
      if (rectsOverlap(tr, ir)) {
        issues.push(`TEXT-ON-IMAGE: <${t.tagName.toLowerCase()}> "${t.textContent.trim().slice(0, 40)}" overlaps <img alt="${im.alt}">`);
      }
    }
  }
  const blockSelectors = ['.feature-media', '.callout', '.mode-card', '.license-box', '.hero-media', '.hero-copy'];
  const blocks = Array.from(document.querySelectorAll(blockSelectors.join(',')));
  for (let i = 0; i < blocks.length; i++) {
    for (let j = i + 1; j < blocks.length; j++) {
      const a = blocks[i], b = blocks[j];
      if (a.contains(b) || b.contains(a)) continue;
      const ar = a.getBoundingClientRect(), br = b.getBoundingClientRect();
      if (ar.width === 0 || br.width === 0) continue;
      if (rectsOverlap(ar, br)) issues.push(`BLOCK-OVERLAP: ${a.className} overlaps ${b.className}`);
    }
  }
  const h2s = Array.from(document.querySelectorAll('h2'));
  const lefts = h2s.map((h) => Math.round(h.getBoundingClientRect().left));
  if (lefts.length) {
    const first = lefts[0];
    lefts.forEach((l, idx) => {
      if (Math.abs(l - first) > 1) issues.push(`H2-MISALIGN: h2 #${idx} left=${l} vs first=${first}`);
    });
  }
  if (document.documentElement.scrollWidth > window.innerWidth + 1) {
    issues.push(`HORIZONTAL-SCROLL: scrollWidth=${document.documentElement.scrollWidth} innerWidth=${window.innerWidth}`);
  }
  // Gap between the hero block and the next section shouldn't blow out into
  // dead whitespace (the bug this landing revision fixed: a grid row that
  // only the taller copy column occupied, leaving a visible hole).
  const hero = document.querySelector('.hero');
  const nextSection = document.querySelector('.hero ~ section');
  if (hero && nextSection && window.innerWidth > 900) {
    const gap = Math.round(nextSection.getBoundingClientRect().top - hero.getBoundingClientRect().bottom);
    if (gap > 160) issues.push(`HERO-GAP-TOO-LARGE: ${gap}px between hero and next section (max 160px)`);
  }
  // Ken Burns must fully stop under prefers-reduced-motion.
  const kenBurnsImgs = Array.from(document.querySelectorAll('.hero-media img, .feature-media img'));
  for (const img of kenBurnsImgs) {
    const name = getComputedStyle(img).animationName;
    if (window.__reducedMotion && name !== 'none') {
      issues.push(`KEN-BURNS-NOT-DISABLED: <img alt="${img.alt}"> animation-name="${name}" under prefers-reduced-motion`);
    }
  }
  // The hero image is the argument, so its column must be genuinely wider than
  // the text column — not just "widened" in the CSS ratio while grid auto-
  // placement (definite-row-but-auto-column items are placed before fully-auto
  // ones) silently swaps which physical column each side lands in.
  const heroCopy = document.querySelector('.hero-copy');
  const heroMedia = document.querySelector('.hero-media');
  if (heroCopy && heroMedia && window.innerWidth > 900) {
    const copyW = heroCopy.getBoundingClientRect().width;
    const mediaW = heroMedia.getBoundingClientRect().width;
    if (mediaW < copyW * 1.2) {
      issues.push(`HERO-COLUMN-RATIO: hero-media width=${Math.round(mediaW)} not >= 1.2x hero-copy width=${Math.round(copyW)}`);
    }
  }
  return { viewport: `${window.innerWidth}x${window.innerHeight}`, issueCount: issues.length, issues };
}

const browser = await chromium.launch();
let anyFail = false;
const results = [];
for (const size of sizes) {
  const page = await browser.newPage({ viewport: { width: size.width, height: size.height } });
  await page.goto(URL, { waitUntil: 'networkidle' });
  const shotPath = join(OUT_DIR, `landing-${size.name}.png`);
  await page.screenshot({ path: shotPath, fullPage: true });
  const result = await page.evaluate(inPageCheck);
  results.push({ size: size.name, screenshot: shotPath, ...result });
  if (result.issueCount > 0) anyFail = true;
  await page.close();
}

// Reduced-motion pass at desktop width only — this is a media-query
// override, not a viewport concern, so one size is enough.
{
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, reducedMotion: 'reduce' });
  await page.addInitScript(() => { window.__reducedMotion = true; });
  await page.goto(URL, { waitUntil: 'networkidle' });
  const result = await page.evaluate(inPageCheck);
  results.push({ size: '1920x1080-reduced-motion', ...result });
  if (result.issueCount > 0) anyFail = true;
  await page.close();
}
await browser.close();
console.log(JSON.stringify(results, null, 2));
if (anyFail) process.exit(1);
