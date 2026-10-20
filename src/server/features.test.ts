import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import express from "express";
import {
  FEATURE_GROUPS,
  FEATURES,
  renderFeaturesHtml,
  type FeatureItem,
  type FeatureGroupId,
} from "./features.js";
import { ROUTE_SECURITY_REGISTRY } from "./security-route-registry.js";

// Root directory of repository (resolve relative to current test file)
const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

test("FEATURE_GROUPS contains all 5 required groups in expected logical order", () => {
  const expectedGroups: FeatureGroupId[] = [
    "at-the-table",
    "campaign-memory",
    "characters",
    "deployment-modes",
    "privacy-control",
  ];

  assert.equal(FEATURE_GROUPS.length, 5, "Must have exactly 5 feature groups");
  const actualIds = FEATURE_GROUPS.map((g) => g.id);
  assert.deepEqual(actualIds, expectedGroups, "Group IDs and order must match specification");

  for (const group of FEATURE_GROUPS) {
    assert.ok(group.title.trim().length > 0, `Group ${group.id} must have a title`);
    assert.ok(group.description.trim().length > 0, `Group ${group.id} must have a description`);
  }
});

test("FEATURES configuration contains valid, unique, and fully populated items", () => {
  assert.ok(FEATURES.length >= 15, `Expected at least 15 features, got ${FEATURES.length}`);

  const seenIds = new Set<string>();
  const groupCounts: Record<FeatureGroupId, number> = {
    "at-the-table": 0,
    "campaign-memory": 0,
    characters: 0,
    "deployment-modes": 0,
    "privacy-control": 0,
  };

  for (const feature of FEATURES) {
    // Unique ID check
    assert.ok(!seenIds.has(feature.id), `Duplicate feature ID: ${feature.id}`);
    seenIds.add(feature.id);

    // Group check
    assert.ok(feature.group in groupCounts, `Feature ${feature.id} belongs to unknown group ${feature.group}`);
    groupCounts[feature.group]++;

    // Title & description
    assert.ok(feature.title.trim().length > 0, `Feature ${feature.id} must have title`);
    assert.ok(feature.description.trim().length > 0, `Feature ${feature.id} must have description`);

    // Availability validation
    assert.ok(
      ["available", "provider-dependent", "coming-soon"].includes(feature.availability),
      `Feature ${feature.id} has invalid availability: ${feature.availability}`,
    );

    // Condition requirements: provider-dependent and coming-soon items must specify condition details
    if (feature.availability === "provider-dependent" || feature.availability === "coming-soon") {
      assert.ok(
        feature.condition && feature.condition.trim().length > 0,
        `Feature ${feature.id} (${feature.availability}) must document its requirement condition`,
      );
    }

    // Evidence checks: must have at least one module and at least one test
    assert.ok(feature.evidence.modules.length > 0, `Feature ${feature.id} must specify implementation modules`);
    assert.ok(feature.evidence.tests.length > 0, `Feature ${feature.id} must specify test files`);

    // Screenshot sanity if present
    if (feature.screenshot) {
      assert.ok(feature.screenshot.src.startsWith("/"), `Screenshot src must start with /: ${feature.screenshot.src}`);
      assert.ok(feature.screenshot.alt.trim().length > 0, `Screenshot must have alt text: ${feature.id}`);
    }
  }

  // Each group must have at least 2 features
  for (const [group, count] of Object.entries(groupCounts)) {
    assert.ok(count >= 2, `Group ${group} has only ${count} features (must have at least 2)`);
  }
});

test("Evidence guard: every referenced module file exists on disk", () => {
  for (const feature of FEATURES) {
    for (const mod of feature.evidence.modules) {
      const fullPath = path.resolve(REPO_ROOT, mod);
      assert.ok(
        fs.existsSync(fullPath),
        `Feature "${feature.id}" references missing module on disk: ${mod} (${fullPath})`,
      );
    }
  }
});

test("Evidence guard: every referenced test file exists on disk", () => {
  for (const feature of FEATURES) {
    for (const t of feature.evidence.tests) {
      const fullPath = path.resolve(REPO_ROOT, t);
      assert.ok(
        fs.existsSync(fullPath),
        `Feature "${feature.id}" references missing test file on disk: ${t} (${fullPath})`,
      );
    }
  }
});

test("Evidence guard: every referenced route is registered in ROUTE_SECURITY_REGISTRY", () => {
  const registeredRouteKeys = new Set(
    ROUTE_SECURITY_REGISTRY.map((r) => `${r.method} ${r.path}`),
  );

  for (const feature of FEATURES) {
    if (feature.evidence.routes) {
      for (const routeKey of feature.evidence.routes) {
        assert.ok(
          registeredRouteKeys.has(routeKey),
          `Feature "${feature.id}" references route "${routeKey}" not present in ROUTE_SECURITY_REGISTRY`,
        );
      }
    }
  }
});

test("Evidence guard: screenshots reference existing public assets", () => {
  for (const feature of FEATURES) {
    if (feature.screenshot) {
      // e.g. /landing/hero.jpg -> public/landing/hero.jpg
      const publicPath = path.resolve(REPO_ROOT, "public", feature.screenshot.src.replace(/^\//, ""));
      assert.ok(
        fs.existsSync(publicPath),
        `Feature "${feature.id}" references missing public screenshot: ${publicPath}`,
      );
    }
  }
});

test("Availability truthfulness: coming-soon or provider-dependent features never render as available", () => {
  const html = renderFeaturesHtml();

  // Hosted cloud is coming soon — must not have badge-live
  const hostedSection = html.slice(html.indexOf('id="hosted-cloud"'));
  const hostedEnd = hostedSection.indexOf("</article>");
  const hostedCardHtml = hostedSection.slice(0, hostedEnd);

  assert.ok(hostedCardHtml.includes("badge-soon"), "Hosted card must render badge-soon");
  assert.ok(!hostedCardHtml.includes("badge-live"), "Hosted card must NOT render badge-live");
  assert.ok(hostedCardHtml.includes("In active development"), "Hosted card must document development status");

  // Scene images is provider-dependent — must render badge-provider, not badge-live
  const sceneSection = html.slice(html.indexOf('id="scene-images"'));
  const sceneEnd = sceneSection.indexOf("</article>");
  const sceneCardHtml = sceneSection.slice(0, sceneEnd);

  assert.ok(sceneCardHtml.includes("badge-provider"), "Scene images card must render badge-provider");
  assert.ok(!sceneCardHtml.includes("badge-live"), "Scene images card must NOT render badge-live");
  assert.ok(sceneCardHtml.includes("PAID_CALLS_ENABLED"), "Scene images card must document paid calls condition");
});

test("renderFeaturesHtml renders complete structure with navigation and all features", () => {
  const html = renderFeaturesHtml();

  // Headers and navigation
  assert.match(html, /<a\s+class="wordmark"\s+href="\/"\s*>Scenekiln<\/a>/);
  assert.match(html, /<a\s+class="top-cta\s+active"\s+href="\/features"\s+aria-current="page">Features<\/a>/);
  assert.match(html, /<a\s+class="top-cta"\s+href="\/how-to-start"[^>]*>How to start<\/a>/);
  assert.match(html, /<a\s+class="top-cta"\s+href="\/app"\s*>Open the app<\/a>/);

  // Footer
  assert.match(html, /<a\s+href="\/features"\s*>Features<\/a>/);
  assert.match(html, /<a\s+href="\/how-to-start"\s*>How to start<\/a>/);
  assert.match(html, /<a\s+href="\/privacy"\s*>Privacy Policy<\/a>/);
  assert.match(html, /<a\s+href="\/terms"\s*>Terms of Service<\/a>/);

  // All groups
  for (const group of FEATURE_GROUPS) {
    assert.ok(html.includes(`id="${group.id}"`), `HTML must contain section id="${group.id}"`);
    assert.ok(html.includes(`<h2>${group.title}</h2>`), `HTML must contain group title "${group.title}"`);
  }

  // All features
  for (const feature of FEATURES) {
    assert.ok(html.includes(`id="${feature.id}"`), `HTML must contain article id="${feature.id}"`);
    const escapedTitle = feature.title.replace(/&/g, "&amp;");
    assert.ok(html.includes(escapedTitle), `HTML must contain feature title "${feature.title}"`);
  }
});

test("Express GET /features returns HTTP 200 with HTML content", async () => {
  const app = express();
  app.get("/features", (_req, res) => {
    res.type("html").send(renderFeaturesHtml());
  });

  const server = app.listen(0);
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const port = addr.port;

    const res = await fetch(`http://127.0.0.1:${port}/features`);
    assert.equal(res.status, 200, "GET /features must return 200");
    const contentType = res.headers.get("content-type") || "";
    assert.ok(contentType.includes("text/html"), `Content-Type should be text/html, got ${contentType}`);

    const body = await res.text();
    assert.ok(body.includes("<h1>What Scenekiln supports</h1>"));
    assert.ok(body.includes('id="at-the-table"'));
    assert.ok(body.includes('id="privacy-control"'));
  } finally {
    server.close();
  }
});

test("Mutation testing: validation detects missing module evidence or invalid route", () => {
  function validateFeatureEvidence(items: readonly FeatureItem[]) {
    const registeredRouteKeys = new Set(ROUTE_SECURITY_REGISTRY.map((r) => `${r.method} ${r.path}`));
    for (const item of items) {
      for (const mod of item.evidence.modules) {
        if (!fs.existsSync(path.resolve(REPO_ROOT, mod))) {
          throw new Error(`Missing module: ${mod}`);
        }
      }
      if (item.evidence.routes) {
        for (const route of item.evidence.routes) {
          if (!registeredRouteKeys.has(route)) {
            throw new Error(`Unregistered route: ${route}`);
          }
        }
      }
    }
  }

  // Baseline passes
  assert.doesNotThrow(() => validateFeatureEvidence(FEATURES));

  // Mutation 1: non-existent module fails
  const mutatedModule: FeatureItem[] = [
    {
      ...FEATURES[0],
      evidence: {
        ...FEATURES[0].evidence,
        modules: ["src/non-existent-module-xyz.ts"],
      },
    },
  ];
  assert.throws(() => validateFeatureEvidence(mutatedModule), /Missing module: src\/non-existent-module-xyz\.ts/);

  // Mutation 2: unverified route fails
  const mutatedRoute: FeatureItem[] = [
    {
      ...FEATURES[0],
      evidence: {
        ...FEATURES[0].evidence,
        routes: ["GET /api/fake-unregistered-route"],
      },
    },
  ];
  assert.throws(() => validateFeatureEvidence(mutatedRoute), /Unregistered route: GET \/api\/fake-unregistered-route/);
});
