// Offline classification of dangling edges against an operator-supplied mapping.
// No provider call or graph write. Keep reports and mappings outside the repo.
// Usage: node dist/scripts/facts-repair-dangling-report.js <report.txt> <mapping.json>
// mapping.json is an object from tempName to display name (or null if no node exists).
import { readFileSync } from "node:fs";

const REPORT_PATH = process.argv[2] ?? process.env.SCENEKILN_DANGLING_REPORT ?? "";
const MAPPING_PATH = process.argv[3] ?? process.env.SCENEKILN_DANGLING_MAPPING ?? "";
if (!REPORT_PATH || !MAPPING_PATH) {
  console.error("Usage: node dist/scripts/facts-repair-dangling-report.js <report.txt> <mapping.json>");
  process.exit(1);
}
const mapping: unknown = JSON.parse(readFileSync(MAPPING_PATH, "utf-8"));
if (!mapping || typeof mapping !== "object" || Array.isArray(mapping) ||
    Object.values(mapping).some((value) => value !== null && typeof value !== "string")) {
  throw new Error("Mapping must be an object with string or null values");
}
const KNOWN_NEW_NODE_NAMES = Object.fromEntries(
  Object.entries(mapping).map(([key, value]) => [key.toLowerCase(), value]),
) as Record<string, string | null>;

function foldLabel(s: string): string {
  // Same ё/е folding as src/facts/extraction.ts: Russian transcripts use the two spellings interchangeably.
  return s.trim().toLowerCase().replace(/ё/g, "е").replace(/[\s_]+/g, " ");
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface EdgeLine {
  raw: string;
  from: string;
  type: string;
  to: string;
}

function parseEdges(text: string): EdgeLine[] {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .map((l) => {
      const m = l.match(/^(.+?) - (\S+) -> (.+)$/);
      if (!m) throw new Error(`Unparseable line: ${l}`);
      return { raw: l, from: m[1], type: m[2], to: m[3] };
    });
}

function classify(side: string): { resolved: boolean; reason: string } {
  if (UUID_RE.test(side)) {
    // Old-graph reference — reduceSessionFacts already resolves these via matchedNodeId
    // (the pre-existing bug was new-tempName matching only); unaffected by this fix.
    return { resolved: true, reason: "existing node id (unaffected by this bug)" };
  }
  const knownName = KNOWN_NEW_NODE_NAMES[side.toLowerCase()];
  if (knownName === undefined) {
    return { resolved: false, reason: "no forensic mapping recorded for this tempName" };
  }
  if (knownName === null) {
    return { resolved: false, reason: "no node was ever created for this tempName — needs a human decision (new NPC vs alias)" };
  }
  const foldedSide = foldLabel(side);
  const foldedName = foldLabel(knownName);
  if (foldedSide === foldedName) {
    return { resolved: true, reason: `fold-matches new node "${knownName}"` };
  }
  return { resolved: false, reason: `fold-normalization does NOT bridge "${side}" <-> "${knownName}" (cross-language/alias mismatch, not a case, Russian yo-ye spelling, or underscore-vs-space variant)` };
}

const text = readFileSync(REPORT_PATH, "utf-8");
const edges = parseEdges(text);

let resolved = 0;
let stillDangling = 0;
console.log(`${edges.length} edges replayed from ${REPORT_PATH}\n`);
for (const e of edges) {
  const fromR = classify(e.from);
  const toR = classify(e.to);
  const ok = fromR.resolved && toR.resolved;
  if (ok) resolved++;
  else stillDangling++;
  console.log(`${ok ? "OK  " : "STILL DANGLING"} ${e.from} -${e.type}-> ${e.to}`);
  if (!fromR.resolved) console.log(`  from: ${fromR.reason}`);
  if (!toR.resolved) console.log(`  to:   ${toR.reason}`);
}
console.log(`\n${resolved}/${edges.length} would resolve under the new fold-normalization matching; ${stillDangling} remain dangling.`);
