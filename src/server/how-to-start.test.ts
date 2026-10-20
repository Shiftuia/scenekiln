import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import {
  HOW_TO_START_SECTIONS,
  isHowToStartScaffold,
  IS_HOW_TO_START_SCAFFOLD,
  renderHowToStartHtml,
  type HowToStartSection,
} from "./how-to-start.js";

const REQUIRED_SECTION_IDS = [
  "what-you-need",
  "create-campaign",
  "add-characters",
  "before-the-game",
  "during-the-game",
  "after-the-game",
  "costs",
  "privacy",
] as const;

test("HOW_TO_START_SECTIONS has exactly eight ordered sections matching specification", () => {
  assert.equal(HOW_TO_START_SECTIONS.length, 8, "Must have exactly eight sections");

  const actualIds = HOW_TO_START_SECTIONS.map((s) => s.id);
  assert.deepEqual(actualIds, REQUIRED_SECTION_IDS, "Section IDs and order must match specification");

  // Verify orders are 1..8
  HOW_TO_START_SECTIONS.forEach((s, idx) => {
    assert.equal(s.order, idx + 1, `Section ${s.id} order should be ${idx + 1}`);
    assert.ok(s.title.trim().length > 0, `Section ${s.id} must have a non-empty title`);
    assert.ok(s.description.trim().length > 0, `Section ${s.id} must have a non-empty description`);
    // Production config: all sections must be incomplete (no pretend completed sections)
    assert.equal(s.completed, false, `Section ${s.id} in production config must be completed=false`);
  });
});

test("validation detects missing or out-of-order required sections", () => {
  function validateSections(sections: readonly HowToStartSection[]) {
    const ids = sections.map((s) => s.id);
    for (const reqId of REQUIRED_SECTION_IDS) {
      if (!ids.includes(reqId)) {
        throw new Error(`Missing required section: ${reqId}`);
      }
    }
    if (ids.length !== REQUIRED_SECTION_IDS.length) {
      throw new Error(`Expected exactly ${REQUIRED_SECTION_IDS.length} sections, got ${ids.length}`);
    }
    for (let i = 0; i < REQUIRED_SECTION_IDS.length; i++) {
      if (ids[i] !== REQUIRED_SECTION_IDS[i]) {
        throw new Error(`Section at index ${i} must be ${REQUIRED_SECTION_IDS[i]}, got ${ids[i]}`);
      }
    }
  }

  // Baseline passes
  assert.doesNotThrow(() => validateSections(HOW_TO_START_SECTIONS));

  // Mutation 1: removing a section throws
  const missingOne = HOW_TO_START_SECTIONS.filter((s) => s.id !== "costs");
  assert.throws(() => validateSections(missingOne), /Missing required section: costs/);

  // Mutation 2: swapping order throws
  const swapped = [...HOW_TO_START_SECTIONS];
  const tmp = swapped[0];
  swapped[0] = swapped[1];
  swapped[1] = tmp;
  assert.throws(() => validateSections(swapped), /Section at index 0 must be what-you-need/);
});

test("isHowToStartScaffold and IS_HOW_TO_START_SCAFFOLD detect completion correctly", () => {
  // Production config is a scaffold
  assert.equal(IS_HOW_TO_START_SCAFFOLD, true, "Production config must be scaffold");
  assert.equal(isHowToStartScaffold(HOW_TO_START_SECTIONS), true);

  // If any single section is incomplete, it is still a scaffold
  const almostComplete: HowToStartSection[] = HOW_TO_START_SECTIONS.map((s, idx) => ({
    ...s,
    completed: idx !== 4, // 5th section is incomplete
  }));
  assert.equal(isHowToStartScaffold(almostComplete), true);

  // Only when ALL sections are completed is it not a scaffold
  const fullyComplete: HowToStartSection[] = HOW_TO_START_SECTIONS.map((s) => ({
    ...s,
    completed: true,
  }));
  assert.equal(isHowToStartScaffold(fullyComplete), false);
});

test("renderHowToStartHtml renders noindex for scaffold and indexability only when fully populated", () => {
  // 1. Default (scaffold)
  const scaffoldHtml = renderHowToStartHtml();
  assert.match(scaffoldHtml, /<meta\s+name="robots"\s+content="noindex"\s*\/?>/, "Scaffold must render noindex");
  assert.doesNotMatch(scaffoldHtml, /content="index,\s*follow"/, "Scaffold must not render index, follow");

  // 2. Incomplete sections explicitly passed
  const incompleteHtml = renderHowToStartHtml({
    sections: [
      { id: "what-you-need", order: 1, title: "What you need", description: "Desc", completed: true },
      { id: "costs", order: 2, title: "Costs", description: "Desc", completed: false },
    ],
  });
  assert.match(incompleteHtml, /<meta\s+name="robots"\s+content="noindex"\s*\/?>/);

  // 3. Fully completed sections
  const fullyComplete: HowToStartSection[] = HOW_TO_START_SECTIONS.map((s) => ({
    ...s,
    completed: true,
  }));
  const completeHtml = renderHowToStartHtml({ sections: fullyComplete });
  assert.doesNotMatch(completeHtml, /content="noindex"/, "Completed page must not contain noindex");
  assert.match(completeHtml, /<meta\s+name="robots"\s+content="index,\s*follow"\s*\/?>/, "Completed page must be indexable");
});

test("renderHowToStartHtml renders all eight sections in order with titles, descriptions, and Coming soon badges", () => {
  const html = renderHowToStartHtml();

  // Header and wordmark
  assert.match(html, /<a\s+class="wordmark"\s+href="\/"\s*>Scenekiln<\/a>/);
  assert.match(html, /<a\s+class="top-cta"\s+href="\/app"\s*>Open the app<\/a>/);

  // Footer links
  assert.match(html, /<a\s+href="\/how-to-start"\s*>How to start<\/a>/);
  assert.match(html, /<a\s+href="\/privacy"\s*>Privacy Policy<\/a>/);
  assert.match(html, /<a\s+href="\/terms"\s*>Terms of Service<\/a>/);

  // Check section occurrences and relative order
  let lastIndex = 0;
  for (const s of HOW_TO_START_SECTIONS) {
    const sectionTag = `id="${s.id}"`;
    const foundIndex = html.indexOf(sectionTag);
    assert.ok(foundIndex > -1, `Section ${s.id} must be in HTML`);
    assert.ok(foundIndex > lastIndex, `Section ${s.id} must appear after previous section (order check)`);
    lastIndex = foundIndex;

    // Verify title and description
    assert.ok(html.includes(`<h2>${s.title}</h2>`), `Section title "${s.title}" must be present in h2`);
    assert.ok(
      html.includes(s.description.replace(/'/g, "&#039;")),
      `Section description for "${s.id}" must be present in HTML`,
    );
  }

  // In scaffold state, all 8 sections must have Coming soon badges
  const comingSoonCount = (html.match(/class="badge badge-soon">Coming soon<\/span>/g) || []).length;
  assert.equal(comingSoonCount, 8, "All 8 sections must have Coming soon badges in scaffold mode");
});

test("Express GET /how-to-start returns HTTP 200 with HTML content", async () => {
  const app = express();
  app.get("/how-to-start", (_req, res) => {
    res.type("html").send(renderHowToStartHtml());
  });

  const server = app.listen(0);
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const port = addr.port;

    const res = await fetch(`http://127.0.0.1:${port}/how-to-start`);
    assert.equal(res.status, 200, "GET /how-to-start must return 200");
    const contentType = res.headers.get("content-type") || "";
    assert.ok(contentType.includes("text/html"), `Content-Type should be text/html, got ${contentType}`);

    const body = await res.text();
    assert.ok(body.includes("<h1>How to start</h1>"));
    assert.ok(body.includes('id="what-you-need"'));
    assert.ok(body.includes('id="privacy"'));
  } finally {
    server.close();
  }
});
