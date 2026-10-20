#!/usr/bin/env node
// Groups coverage/coverage-summary.json (produced by `npm run test:coverage`)
// into product areas, and reports the 5 worst-covered files per area. Path
// buckets below mirror src/ and public-src/src/ as they exist today — when
// the tree is reorganized, update AREAS to match.
import { readFileSync } from "node:fs";
import path from "node:path";

const summaryPath = path.resolve("coverage/coverage-summary.json");
let summary;
try {
  summary = JSON.parse(readFileSync(summaryPath, "utf8"));
} catch (err) {
  console.error(`Could not read ${summaryPath}: ${err.message}`);
  console.error("Run `npm run test:coverage` (via scripts/test-local.sh) first.");
  process.exit(1);
}

const AREAS = [
  { name: "Recording & sessions", match: [/^src\/session\//, /^src\/pipeline\//, /^src\/campaign\//] },
  { name: "Transcription & analysis", match: [/^src\/transcription\//, /^src\/groq\//, /^src\/llm\/(chat-body|scene-analysis|scene-state|groq|logging)/] },
  { name: "Image generation & prompts", match: [/^src\/image\//, /^src\/llm\/(prompts|visual-cards|visual-workflow)/] },
  { name: "Facts graph (extract, ask, prune)", match: [/^src\/facts\//] },
  { name: "Recap & TTS", match: [/^src\/recap\//, /^src\/tts\//] },
  { name: "Billing (spend-guard, PAID_CALLS_ENABLED, ledger, balance)", match: [/^src\/billing\//, /^src\/costs\//, /^src\/byok\//, /^src\/openrouter\//, /^src\/llm\/(openrouter|provider|json-schema)/] },
  { name: "Privacy (account deletion, export, consent)", match: [/^src\/privacy\//, /^src\/identity\/account-(deletion|export)/] },
  { name: "Auth & accounts (OAuth, magic-link, password, sessions/cookies)", match: [/^src\/identity\//] },
  { name: "Campaigns & access (roles, isolation)", match: [/^src\/server\/(admin-routes|membership-gate)/] },
  { name: "Server (routes, security registry, health)", match: [/^src\/server\//, /^src\/db\//, /^src\/storage\//, /^src\/settings\//, /^src\/config\.ts$/, /^src\/index\.ts$/, /^src\/types\.ts$/, /^src\/cli\//] },
  { name: "Frontend (public-src/src)", match: [/^public-src\/src\//] },
];

const root = process.cwd();
const files = Object.entries(summary).filter(([key]) => key !== "total");

const buckets = new Map(AREAS.map((a) => [a.name, []]));
const unmatched = [];

for (const [absPath, stats] of files) {
  const rel = path.relative(root, absPath).replaceAll(path.sep, "/");
  const area = AREAS.find((a) => a.match.some((re) => re.test(rel)));
  if (area) {
    buckets.get(area.name).push({ rel, stats });
  } else {
    unmatched.push(rel);
  }
}

function pct(stats, key) {
  return stats[key]?.pct ?? 0;
}

function aggregate(entries) {
  const totals = { lines: [0, 0], branches: [0, 0], functions: [0, 0] };
  for (const { stats } of entries) {
    for (const key of Object.keys(totals)) {
      totals[key][0] += stats[key]?.covered ?? 0;
      totals[key][1] += stats[key]?.total ?? 0;
    }
  }
  const pctOf = ([covered, total]) => (total === 0 ? 100 : (covered / total) * 100);
  return {
    lines: pctOf(totals.lines),
    branches: pctOf(totals.branches),
    functions: pctOf(totals.functions),
  };
}

console.log("# Coverage by area\n");
for (const area of AREAS) {
  const entries = buckets.get(area.name);
  if (entries.length === 0) continue;
  const agg = aggregate(entries);
  console.log(`## ${area.name}`);
  console.log(
    `lines ${agg.lines.toFixed(1)}% / branches ${agg.branches.toFixed(1)}% / functions ${agg.functions.toFixed(1)}% (${entries.length} files)`,
  );
  const worst = [...entries]
    .sort((a, b) => pct(a.stats, "lines") - pct(b.stats, "lines"))
    .slice(0, 5);
  for (const { rel, stats } of worst) {
    console.log(`  - ${rel}: lines ${pct(stats, "lines").toFixed(1)}%, branches ${pct(stats, "branches").toFixed(1)}%, functions ${pct(stats, "functions").toFixed(1)}%`);
  }
  console.log("");
}

if (unmatched.length > 0) {
  console.log(`## Unmatched (${unmatched.length} files not in any area bucket — update AREAS in scripts/coverage-by-area.mjs)`);
  for (const rel of unmatched) console.log(`  - ${rel}`);
}
